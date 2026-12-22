import { scheduleWorld } from '../modules/external-world/schedule.js';
import { loadConfig } from '../config/config.js';
import { createDependencies } from '../plugins/dependencies.js';
import { createTaskScheduler } from '../apps/task-workflows.js';
import { scheduleChatCleanup } from '../modules/chat/cleanup.js';
import { QueuePublisher } from '../modules/tasks/publisher.js';
import { serve } from './runtime.js';
import { buildBase } from '../apps/base.js';
import { ParserMachineError } from '../lib/document-parser-machine/index.js';
import {ProcessingNodes} from '../modules/processing-nodes/service.js';
import { EcsPowerError } from '../integrations/ecs-power.js';
import { RuntimeSettings, currentRuntimeConfig } from '../modules/runtime-settings/service.js';
import { tracedOperation, currentTelemetryFields } from '../observability/telemetry.js';
import { withApplicationMetrics } from '../plugins/metrics.js';
const config=loadConfig('scheduler');const dependencies=createDependencies(config);
const publisher=new QueuePublisher(config);
const settings=new RuntimeSettings(dependencies.pool!,config);
let stopping=false,active=false,closingMonitors=false,lastScan=Number.NEGATIVE_INFINITY,lastWarning=Number.NEGATIVE_INFINITY,timer:NodeJS.Timeout|undefined,inflight:Promise<void>|undefined;
let healthVerifiedAt=Number.NEGATIVE_INFINITY;
const app=await buildBase({config,dependencies,backgroundHealthy:()=>!stopping&&performance.now()-lastScan<15000&&performance.now()-healthVerifiedAt<25000,backgroundActive:()=>Number(active)+Number(closingMonitors)});
const scheduler=createTaskScheduler(dependencies.pool!,publisher,config.instanceId,config.taskRedeliveryMs,app.metrics);
// Keep cloud RPC latency out of the durable task/outbox scan.
const parserMachine=new ProcessingNodes(dependencies.pool!,config);
let monitorsClosed:Promise<void>|undefined;
const closeMonitors=()=>{if(!monitorsClosed){closingMonitors=true;monitorsClosed=parserMachine.close().finally(()=>{closingMonitors=false;});}return monitorsClosed;};
app.lifecycle.onDrain(()=>{stopping=true;if(timer)clearTimeout(timer);return closeMonitors();});
await parserMachine.startMonitors(error=>{app.log.warn({code:error instanceof ParserMachineError||error instanceof EcsPowerError?error.code:'PROCESSING_NODE_SCAN_FAILED'},'Processing node scan failed');});
let nextWorldScan=0;
let nextHealthCheck=0;
let scanIntervalMs=config.schedulerIntervalMs;
async function tick(){
 active=true;
 let scanFields:ReturnType<typeof currentTelemetryFields>={};
 try{
  // One validated snapshot for this entire durable task scheduling round.
  const backlog=await withApplicationMetrics(app.metrics,()=>tracedOperation('scheduler.tick',{},()=>{scanFields=currentTelemetryFields();return settings.run(async()=>{
   scanIntervalMs=currentRuntimeConfig()?.schedulerIntervalMs??config.schedulerIntervalMs;
   const result=await scheduler.tick(()=>stopping);
   if(!stopping)await scheduleChatCleanup(dependencies.pool!,()=>publisher.wakeChatCleanup());
   if(config.worldEnabled && !stopping && performance.now()>=nextWorldScan) {
     nextWorldScan=performance.now()+5000;
     await scheduleWorld(dependencies.pool!,Boolean(config.worldSourceFile || config.worldRemote),
       (jobs,collection)=>publisher.wakeWorld(jobs,collection),config.worldRemote)
       .catch(()=>app.log.warn({code:'WORLD_SCHEDULE_FAILED'},'External world scan unavailable'));
   }
   return result;
  });}));lastScan=performance.now();
  app.metrics.recordTaskRecoveryFailures(backlog.recoveryFailures.length);
  for(const failure of backlog.recoveryFailures){
   if(failure.code==='TASK_RECOVERY_LOCK_TIMEOUT')
    app.log.warn({event:'task.recovery.deferred',...failure,...scanFields},'Task recovery deferred after waiting for a database lock');
   else app.log.error({event:'task.recovery.failed',...failure,...scanFields},'Task recovery invariant failed; task retained for investigation');
  }
  if(!stopping&&performance.now()>=nextHealthCheck)await publisher.scheduleLinkHealth().then(()=>{
    healthVerifiedAt=performance.now();nextHealthCheck=healthVerifiedAt+10000;
   },()=>{
    healthVerifiedAt=Number.NEGATIVE_INFINITY;
    app.log.warn({code:'LINK_HEALTH_SCHEDULE_FAILED'},'Link health schedule unavailable');
   });
  if(backlog.oldestDueSeconds>60&&performance.now()-lastWarning>60000){app.log.warn({backlog:backlog.dueCount,oldestSeconds:backlog.oldestDueSeconds,...scanFields},'Task delivery backlog');lastWarning=performance.now();}}
 catch{app.log.warn({code:'SCHEDULER_SCAN_FAILED',...scanFields},'Task scan failed');}
 finally{active=false;if(!stopping)timer=setTimeout(()=>{inflight=tick();},scanIntervalMs);}
}
inflight=tick();
app.addHook('preClose',async()=>{stopping=true;if(timer)clearTimeout(timer);await Promise.all([inflight,closeMonitors()]);await publisher.close();});
await serve(app,config);
