import { configuredDocumentAck } from '../../config/processing-nodes.js';
import type pg from 'pg';
import {createHash,randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {canonical} from '../../lib/crypto.js';
import type {AppConfig} from '../../config/config.js';
import {createDocumentParserMachine,ParserExecutionDeferred,ParserMachineError,type ParserContext,type ParserRequest,type MachineObservation} from '../../lib/document-parser-machine/index.js';
import {DomainError,lock,transaction} from '../identity/store.js';
import {documentAckNode,nodeConfig,nodeFromRow,type Capability,type ProcessingNode} from './model.js';
import {DocumentAckNodePoolStore,reserveReadyDocumentNode} from './document-ack.js';
import {defaultDocumentApi} from '../../config/document-extraction.js';
import {assertSuperadmin,type AdminScope} from '../admin/service.js';
type Runtime=ReturnType<typeof createDocumentParserMachine>;
type Factory=(config:ReturnType<typeof nodeConfig>)=>Runtime;
export type NodeObservation=MachineObservation&{checkedAt:string};
const routing=(node:ProcessingNode)=>canonical({...node,name:'',revision:0,estimateSeconds:null,ackBinding:null,capabilities:[...node.capabilities].sort(),eciFallback:node.eciFallback??null});
const lifecycleRouting=(node:ProcessingNode)=>routing({...node,documentApi:defaultDocumentApi()});
interface BindOptions {
 recoverAdmission?: boolean | undefined;
 retryFrom?: string | undefined;
 nodeId?: string | undefined;
 preferRegistered?: boolean;
 powerOnly?: boolean;
 taskId?: string | undefined;
 fenceBind?: (tx: pg.PoolClient) => Promise<unknown>;
}

export class ProcessingNodes {
 private runtimes=new Map<string,{key:string;runtime:Runtime;connected:Promise<void>}>();
 private timer?:NodeJS.Timeout;private refresh?:Promise<void>;private closed=false;
 private readonly observations=new Map<string,{key:string;until:number;pending:Promise<NodeObservation>}>();
 constructor(private readonly pool:pg.Pool,private readonly config:AppConfig,private readonly factory:Factory=cfg=>createDocumentParserMachine(cfg,config.redisQueueUrl,config.queuePrefix)){ }
 ackDocumentNode():ProcessingNode|undefined{
  const ack = configuredDocumentAck(this.config.processingNodes);
  return ack && documentAckNode(ack);
 }
 async prepareDocumentAckCapacity(): Promise<void> {
  const ack = configuredDocumentAck(this.config.processingNodes);
  if (!ack) return;
  await transaction(this.pool, async tx => {
   await lock(tx, 'processing-nodes');
   for (const endpoint of ack.endpoints) {
    const runtime = await this.runtime(documentAckNode(ack, endpoint), false);
    try {
     await runtime.machine.state.status();
    } catch (error) {
     if (!(error instanceof ParserMachineError) || error.code !== 'DOCUMENT_PARSER_CONFIG_MISMATCH') throw error;
     const assigned = await tx.query('SELECT 1 FROM processing_node_assignments WHERE node_id=$1 AND NOT settled LIMIT 1', [endpoint.nodeId]);
     if (assigned.rowCount) throw new DomainError(409, 'PROCESSING_NODE_NOT_DRAINED');
     await runtime.machine.state.reconfigureIdleCapacity();
    }
   }
  });
 }
 async list():Promise<ProcessingNode[]>{
  if(!this.config.processingNodes.enabled)return [];
  return (await this.pool.query('SELECT * FROM processing_nodes ORDER BY created_at,id')).rows.map(nodeFromRow);
 }
 private async node(id:string){
  if(!this.config.processingNodes.enabled)throw new DomainError(404,'PROCESSING_NODE_NOT_FOUND');
  const row=(await this.pool.query('SELECT * FROM processing_nodes WHERE id=$1',[id])).rows[0];
  if(!row)throw new DomainError(404,'PROCESSING_NODE_NOT_FOUND');
  return nodeFromRow(row);
 }
 async observe(id:string):Promise<NodeObservation>{
  const node=await this.node(id),key=routing(node),cached=this.observations.get(id);
  if(cached?.key===key&&cached.until>Date.now())return cached.pending;
  const pending=(async()=>{
   try{return {...await (await this.runtime(node,false)).machine.observe(),checkedAt:new Date().toISOString()};}
   catch{return {state:'unknown' as const,source:node.mode==='ecs'?'ecs' as const:'http' as const,serviceReady:null,serviceStatus:'not_checked' as const,canStart:false,reason:'PROCESSING_NODE_STATUS_UNAVAILABLE',checkedAt:new Date().toISOString()};}
  })();
  this.observations.set(id,{key,until:Date.now()+3000,pending});return pending;
 }
 async watchStatus(id:string,changed:()=>void){
  const runtime=await this.runtime(await this.node(id),false);let timer:NodeJS.Timeout|undefined;
  const unsubscribe=await runtime.watch(()=>{if(!timer){timer=setTimeout(()=>{timer=undefined;this.observations.delete(id);changed();},300);timer.unref();}});
  return ()=>{if(timer)clearTimeout(timer);unsubscribe();};
 }
 invalidateStatus(id:string){this.observations.delete(id);}
 async runtime(node:ProcessingNode,requireApiToken=true):Promise<Runtime>{
  const cfg={...nodeConfig(node,this.config.processingNodes,requireApiToken),canStop:async()=>!(await this.pool.query('SELECT 1 FROM processing_node_assignments WHERE node_id=$1 AND NOT settled LIMIT 1',[node.id])).rowCount},key=JSON.stringify({...cfg,apiToken:cfg.apiToken?createHash('sha256').update(cfg.apiToken).digest('hex'):undefined});
  let entry=this.runtimes.get(node.id);
  if(entry&&entry.key!==key){await entry.connected;await entry.runtime.close();this.runtimes.delete(node.id);entry=undefined;}
  if(!entry){const runtime=this.factory(cfg);entry={key,runtime,connected:runtime.connect()};this.runtimes.set(node.id,entry);}
  try{await entry.connected;return entry.runtime;}catch(error){if(this.runtimes.get(node.id)===entry)this.runtimes.delete(node.id);await entry.runtime.close().catch(()=>undefined);throw error;}
 }
 async bind(requestId:string,capability:Capability,options:BindOptions={}):Promise<ProcessingNode>{
  const {recoverAdmission,retryFrom,nodeId,powerOnly,taskId,fenceBind,preferRegistered}=options;
  if(!this.config.processingNodes.enabled)throw new DomainError(503,'PROCESSING_NODE_UNAVAILABLE');
  if(powerOnly&&!this.config.processingNodes.cloudControlEnabled)throw new DomainError(503,'PROCESSING_NODE_CLOUD_CONTROL_DISABLED');
  if(!requestId||requestId.length>256||!['document','audio'].includes(capability))throw new DomainError(400,'PROCESSING_ASSIGNMENT_INVALID');
  const binding=await transaction(this.pool,async tx=>{
   // Take the task row before the processing-node lock, as in the cancellation flow.
   if(fenceBind)await fenceBind(tx);
   await lock(tx,'processing-nodes');
   const clearPending = async () => {
    if(taskId)await tx.query('UPDATE tasks SET pending_document_node_id=NULL WHERE id=$1 AND pending_document_node_id IS NOT NULL',[taskId]);
   };
   const ack=capability==='document'?configuredDocumentAck(this.config.processingNodes):undefined;
   const old=(await tx.query('SELECT * FROM processing_node_assignments WHERE request_id=$1',[requestId])).rows[0];
   if(old){
    if(old.capability!==capability)throw new DomainError(409,'PROCESSING_ASSIGNMENT_CONFLICT');
    let snapshot=old.snapshot as ProcessingNode;
    if(old.settled){
     if(!recoverAdmission)throw new DomainError(409,'PROCESSING_ASSIGNMENT_SETTLED');
     const current=await this.currentNode(tx,old.node_id);
     if(!current||routing(current)!==routing(old.snapshot))throw new DomainError(409,'PROCESSING_NODE_CONFIGURATION_CHANGED');
     if(taskId&&current.ackPool&&ack){
      const store=new DocumentAckNodePoolStore(this.pool,ack);
      const unready=ParserExecutionDeferred.waitingFor('startup',current.startupSeconds*1000);
      const full=ParserExecutionDeferred.waitingFor('capacity',current.queueSeconds*1000);
      if(!await store.tryLockTransaction(tx))throw full;
      const state=await store.read(tx);
      const endpoint=store.readyEndpoints(state).find(endpoint=>endpoint.nodeId===current.id);
      if(!endpoint)throw unready;
      if((await store.reserved(tx,current.id)).length>=current.concurrency)throw full;
      await store.markBusy(tx);
      snapshot={...snapshot,ackBinding:endpoint.binding};
     }
     await tx.query('UPDATE processing_node_assignments SET started=false,settled=false,settled_at=NULL,snapshot=$2 WHERE request_id=$1',
      [requestId,JSON.stringify(snapshot)]);
    }
    await clearPending();
    return snapshot;
   }
   let node:ProcessingNode;
   let estimateSeconds:number|undefined;
   let previousNode: ProcessingNode|undefined;
   if(retryFrom){
    const previous=(await tx.query('SELECT * FROM processing_node_assignments WHERE request_id=$1',[retryFrom])).rows[0];
    if(previous){
     if(!previous.settled||previous.capability!==capability)throw new DomainError(409,'PROCESSING_ASSIGNMENT_CONFLICT');
     const current=await this.currentNode(tx,previous.node_id);
     if(!current||lifecycleRouting(current)!==lifecycleRouting(previous.snapshot))throw new DomainError(409,'PROCESSING_NODE_CONFIGURATION_CHANGED');
     previousNode=previous.snapshot as ProcessingNode;
    }else{
     // A queued attempt can fail before it ever reserved a slot. POST always has a prepared callback receipt.
     if(!ack||!taskId||!retryFrom.startsWith(`${taskId}:parse:`)||
      (await tx.query('SELECT 1 FROM document_parse_callbacks WHERE request_id=$1',[retryFrom])).rowCount)
      throw new DomainError(409,'PROCESSING_ASSIGNMENT_CONFLICT');
    }
   }
   // Registered parser nodes use the legacy URI input contract. Synthetic ACK
   // endpoints use native multipart input, including when no URI node exists.
   const registered = !nodeId && !previousNode && (!ack || preferRegistered)
    ? (await tx.query(`SELECT n.* FROM processing_nodes n
       WHERE n.config @> jsonb_build_object('capabilities',jsonb_build_array($1::text))
       ORDER BY (SELECT count(*)::float/(n.config->>'concurrency')::integer FROM processing_node_assignments a WHERE a.node_id=n.id AND NOT a.settled),n.created_at,n.id
       LIMIT 1`,[capability])).rows[0] : undefined;
   if(registered){
    node=nodeFromRow(registered);
   }else if(taskId&&!nodeId&&ack&&(!previousNode||previousNode.ackPool)){
    // Register chat, retries and older work at the same entry point as ordinary document tasks.
    await tx.query('UPDATE tasks SET pending_document_node_id=$2 WHERE id=$1 AND pending_document_node_id IS DISTINCT FROM $2',
     [taskId,ack.queueId]);
    try{
     ({node,estimateSeconds}=await reserveReadyDocumentNode(new DocumentAckNodePoolStore(this.pool,ack),tx,taskId));
    }catch(error){
     if(error instanceof ParserExecutionDeferred)return error; // Keep the pending marker on commit.
     throw error;
    }
   }else if(previousNode){
    node=previousNode;
   }else if(nodeId){
    const current=await this.currentNode(tx,nodeId);
    if(!current)throw new DomainError(404,'PROCESSING_NODE_NOT_FOUND');node=current;
    if(!node.capabilities.includes(capability))throw new DomainError(409,'PROCESSING_ASSIGNMENT_CONFLICT');
   }else if(ack){
    node=documentAckNode(ack);
   }else throw new DomainError(503,'PROCESSING_NODE_UNAVAILABLE');
   nodeConfig(node,this.config.processingNodes,!powerOnly);
   // The pending task and the bound assignment exchange ownership in one commit.
   await tx.query('INSERT INTO processing_node_assignments(request_id,node_id,capability,snapshot) VALUES($1,$2,$3,$4)',
    [requestId,node.id,capability,JSON.stringify({...node,estimateSeconds})]);
   await clearPending();
   return node;
  });
  if(binding instanceof ParserExecutionDeferred)throw binding;
  return binding;
 }
 private async currentNode(tx:pg.PoolClient,id:string){
  const ack=configuredDocumentAck(this.config.processingNodes);
  const endpoint=ack?.endpoints.find(endpoint=>endpoint.nodeId===id);
  if(ack&&endpoint)return documentAckNode(ack,endpoint);
  const row=(await tx.query('SELECT * FROM processing_nodes WHERE id=$1',[id])).rows[0];
  return row?nodeFromRow(row):undefined;
 }
 async assigned(requestId:string,allowSettled=false):Promise<ProcessingNode>{
  const row=(await this.pool.query('SELECT snapshot,settled FROM processing_node_assignments WHERE request_id=$1',[requestId])).rows[0];
  if(!row)throw new DomainError(409,'PROCESSING_ASSIGNMENT_MISSING');if(row.settled&&!allowSettled)throw new DomainError(409,'PROCESSING_ASSIGNMENT_SETTLED');return row.snapshot as ProcessingNode;
 }
 async settle(requestId:string){await this.pool.query('UPDATE processing_node_assignments SET settled=true,settled_at=coalesce(settled_at,now()) WHERE request_id=$1',[requestId]);}
 async markStarted(requestId:string, db:Pick<pg.PoolClient,'query'>=this.pool){
  const result=await db.query('UPDATE processing_node_assignments SET started=true WHERE request_id=$1 AND NOT settled',[requestId]);
  if(result.rowCount!==1)throw new DomainError(409,'PROCESSING_ASSIGNMENT_SETTLED');
 }
 async withNode<T>(capability:Capability,input:ParserRequest&BindOptions,execute:(context:ParserContext,node:ProcessingNode)=>Promise<T>):Promise<T>{
  const powerOnly=input.readiness==='instance';
  if(powerOnly&&!this.config.processingNodes.cloudControlEnabled)throw new DomainError(503,'PROCESSING_NODE_CLOUD_CONTROL_DISABLED');
  let node=input.resume?await this.assigned(input.requestId):await this.bind(input.requestId,capability,{...input,powerOnly});
  if(!node.capabilities.includes(capability))throw new DomainError(409,'PROCESSING_ASSIGNMENT_CONFLICT');
  if(node.ackPool&&!input.resume)node=await this.waitForAck(node,input);
  const runtime=await this.runtime(node,!powerOnly);
  try{
   // Check actual request identities. A queue length can hide a lost active
   // receipt or differ briefly while another request is being settled.
   if(!input.resume){
    const {rows}=await this.pool.query<{request_id:string}>(`SELECT request_id FROM processing_node_assignments
     WHERE node_id=$1 AND NOT settled AND started AND (request_id<>$2 OR $3)`,
     [node.id,input.requestId,!input.taskId]);
    const ids=rows.map(({request_id})=>createHash('sha256').update(request_id).digest('hex'));
    if(!await runtime.machine.state.tracksRequests(ids))throw new DomainError(503,'PROCESSING_NODE_COORDINATION_UNCERTAIN');
   }
   return await runtime.machine.withDocumentParser(input,async context=>{
    // Managed document tasks set this flag in the same transaction as POST intent.
    if(!input.taskId)await this.markStarted(input.requestId);
    return execute(context,node);
   });
  }
  catch(error){
   if(error instanceof ParserMachineError&&error.code==='DOCUMENT_PARSER_QUEUE_FULL'){
    if(input.step){
     if(powerOnly)throw new ParserExecutionDeferred('admitting',3000);
     throw ParserExecutionDeferred.waitingFor('queue-full',node.queueSeconds*1000);
    }
    await this.settle(input.requestId);
   }
   throw error;
  }
  finally{
   // A missing Redis database is not evidence of completion. Require its settled receipt.
   try{const outcome=await runtime.machine.state.requestOutcome(createHash('sha256').update(input.requestId).digest('hex'));
    if(outcome&&['succeeded','failed','cancelled','settled'].includes(outcome))await this.settle(input.requestId);
   }catch{/* Preserve the durable assignment on ambiguous coordination/storage failure. */}
  }
 }
 private async waitForAck(node:ProcessingNode,input:ParserRequest):Promise<ProcessingNode>{
  const ack=configuredDocumentAck(this.config.processingNodes);
  if(!ack)throw new DomainError(409,'PROCESSING_NODE_CONFIGURATION_CHANGED');
  const store=new DocumentAckNodePoolStore(this.pool,ack);
  if(input.step){
   return transaction(this.pool,async tx=>{
    if(!await store.tryLockTransaction(tx))throw ParserExecutionDeferred.waitingFor('capacity',node.queueSeconds*1000);
    const state=await store.read(tx);
    const endpoint=store.readyEndpoints(state).find(endpoint=>endpoint.nodeId===node.id);
    if(!endpoint)
     throw ParserExecutionDeferred.waitingFor('startup',node.startupSeconds*1000);
    if(node.ackBinding?.podUid!==endpoint.binding?.podUid||node.ackBinding?.instanceId!==endpoint.binding?.instanceId
     ||node.ackBinding?.nodeName!==endpoint.binding?.nodeName){
     // This admission has not published an intent yet. Rebind it to the
     // new Pod, keeping the existing reservation and task estimate.
     node={...node,ackBinding:endpoint.binding};
     const moved=await tx.query('UPDATE processing_node_assignments SET snapshot=$2 WHERE request_id=$1 AND NOT started AND NOT settled',
      [input.requestId,JSON.stringify(node)]);
     if(moved.rowCount!==1)throw new DomainError(409,'PROCESSING_ASSIGNMENT_SETTLED');
    }
    await store.markBusy(tx);
    return node;
   });
  }

  const deadline=AbortSignal.timeout(node.startupSeconds*1000);
  const signal=input.admissionSignal?AbortSignal.any([deadline,input.admissionSignal]):deadline;
  try{
   for(;;){
    signal.throwIfAborted();
    const assigned=await transaction(this.pool,async tx=>{
     if(!await store.tryLockTransaction(tx))return;
     const endpoints=store.readyEndpoints(await store.read(tx));
     for(const endpoint of endpoints){
      if((await store.reserved(tx,endpoint.nodeId,input.requestId)).length>=ack.concurrency)continue;
      const next=documentAckNode(ack,endpoint,endpoint.binding);
      const moved=await tx.query(`UPDATE processing_node_assignments SET node_id=$2,snapshot=$3
       WHERE request_id=$1 AND NOT started AND NOT settled`,[input.requestId,next.id,JSON.stringify(next)]);
      if(moved.rowCount!==1)throw new DomainError(409,'PROCESSING_ASSIGNMENT_SETTLED');
      await store.markBusy(tx);
      return next;
     }
    });
    if(assigned)return assigned;
    await delay(1000,undefined,{signal});
   }
  }catch(error){
   await this.settle(input.requestId);
   if(deadline.aborted)throw new ParserMachineError('DOCUMENT_PARSER_STARTUP_TIMEOUT');
   throw error;
  }
 }
 async acknowledgeSettled(input:ParserRequest,db:Pick<pg.PoolClient,'query'>=this.pool){
  const row=(await db.query('SELECT settled,snapshot FROM processing_node_assignments WHERE request_id=$1',[input.requestId])).rows[0];if(row?.settled)return;
  if(!row)throw new DomainError(409,'PROCESSING_ASSIGNMENT_MISSING');
  const runtime=await this.runtime(row.snapshot as ProcessingNode,false);
  await runtime.machine.acknowledgeSettled(input);
  await db.query('UPDATE processing_node_assignments SET settled=true,settled_at=coalesce(settled_at,now()) WHERE request_id=$1',[input.requestId]);
  return row.snapshot as ProcessingNode;
 }
 async startMonitors(onError:(error:unknown)=>void=()=>undefined){
  if(!this.config.processingNodes.cloudControlEnabled)return;
  const update=async()=>{
   try{
    for(const node of await this.list()){
    try{const runtime=await this.runtime(node,false);await runtime.startIdleMonitor({onError});}catch(error){onError(error);}
   }}catch(error){onError(error);}
   finally{if(!this.closed){this.timer=setTimeout(()=>{this.refresh=update();},30000);this.timer.unref();}}
  };this.refresh=update();await this.refresh;
 }
 async close(){this.closed=true;if(this.timer)clearTimeout(this.timer);await this.refresh;await Promise.all([...this.runtimes.values()].map(async e=>{await e.connected.catch(()=>undefined);await e.runtime.close();}));this.runtimes.clear();this.observations.clear();}
 async update(input:ProcessingNode,expectedRevision:number,scope:AdminScope,traceId:string):Promise<ProcessingNode>{
  return transaction(this.pool,async tx=>{
   await assertSuperadmin(tx,scope);
   await lock(tx,'processing-nodes');
   const oldRow=(await tx.query('SELECT * FROM processing_nodes WHERE id=$1 FOR UPDATE',[input.id])).rows[0];
   if(!oldRow)throw new DomainError(404,'PROCESSING_NODE_NOT_FOUND');
   const old=nodeFromRow(oldRow);
   if(old.revision!==expectedRevision)throw new DomainError(409,'CONFIGURATION_CONFLICT');
   const validated=nodeConfig(input,this.config.processingNodes);
   input={...input,name:input.name.trim(),baseUrl:validated.baseUrl,eciFallback:input.eciFallback??null,
    ...(input.capabilities.includes('document')?{documentApi:input.documentApi??defaultDocumentApi()}:{})};
   const changed=routing(old)!==routing(input);
   let release:(()=>Promise<void>)|undefined;
   try{
    if(changed){
     if((await tx.query('SELECT 1 FROM processing_node_assignments WHERE node_id=$1 AND NOT settled LIMIT 1',[input.id])).rowCount)throw new DomainError(409,'PROCESSING_NODE_BUSY');
     const runtime=await this.runtime(old),status=await runtime.machine.state.status();
     if(status){
      if(status.phase!=='ready'||status.active||status.queued||status.uncertain||status.eciTarget||(old.mode==='ecs'&&!status.economicallyStopped))throw new DomainError(409,'PROCESSING_NODE_NOT_DRAINED');
      const token=randomUUID();if(!await runtime.machine.state.lock(token,'configure'))throw new DomainError(409,'PROCESSING_NODE_BUSY');
      release=()=>runtime.machine.state.unlock(token);
      // Freeze old runtimes before publishing the DB revision. DB rollback after this fails closed.
      const nextRuntime=this.factory(nodeConfig(input,this.config.processingNodes));
      try{await nextRuntime.connect();await nextRuntime.machine.state.configureLocked(token,old.mode);}finally{await nextRuntime.close();}
     }
    }
    const revision=expectedRevision+1;
    const config=Object.fromEntries(Object.entries(input).filter(([key])=>key!=='id'&&key!=='revision'));
    await tx.query('UPDATE processing_nodes SET config=$2,revision=$3,updated_at=now() WHERE id=$1',[input.id,JSON.stringify(config),revision]);
    await tx.query('INSERT INTO admin_audit_events(id,admin_id,action,target_id,reason,trace_id) VALUES($1,$2,$3,$4,$5,$6)',[randomUUID(),scope.adminId,'processing-node.update',input.id,JSON.stringify({before:old,after:{...input,revision}}),traceId]);
    return {...input,revision};
   }catch(error){if((error as {code:string}).code==='23505')throw new DomainError(409,'PROCESSING_NODE_IDENTITY_EXISTS');throw error;}
   finally{await release?.();}
  });
 }
}
