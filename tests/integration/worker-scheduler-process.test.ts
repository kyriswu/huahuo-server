import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { loadTestConfig } from '../sms-fixture.js';
import { BillingService } from '../../src/modules/billing/service.js';
import { TaskService } from '../../src/modules/tasks/service.js';
import { QueuePublisher } from '../../src/modules/tasks/publisher.js';
import { createTaskScheduler } from '../../src/apps/task-workflows.js';
import { hash } from '../../src/modules/tasks/model.js';
import type { Delivery } from '../../src/modules/tasks/scheduler.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { migrate } from '../../src/db/migrate.js';
import { insertFixtureSession, insertFixtureUser, testJwtEnv } from './jwt-fixture.js';

const enabled = process.env.WORKER_PROCESS_ACCEPTANCE === 'true';
const cwd = process.cwd(), baseline = process.env.WORKER_SCHEDULER_BASELINE_DIR;
const lease = 1400;
type Role = 'worker' | 'scheduler';
type Task = { id:string; user:'a'|'b'; text:string };
type Fault = { taskId:string; stage:'before'|'after' };
type Attempt = { owner:string; attempt_no:number; state:string; version:number };

const waitFor = <T>(check:()=>T|Promise<T>, timeout=10_000) => vi.waitFor(check,{interval:45,timeout});
const report = (test:string, info:object) => console.log(JSON.stringify({ test,...info }));
const hostKeys = ['PATH','HOME','TMPDIR','TMP','TEMP','LANG','TZ','VOLTA_HOME'];
const hostEnv = Object.fromEntries(hostKeys.map(key=>[key,process.env[key]]));

async function freePort() {
  const server = createServer();
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('ISOLATED_LOOPBACK_REQUIRED');
  await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()));
  return address.port;
}
async function launch(role:Role, dir:string, env:NodeJS.ProcessEnv, delay:number, fault?:Fault) {
  const port = await freePort(), events:{msg?:string;event?:string;time?:number;taskId?:string;service_instance_id?:string}[] = [];
  const sha = dir===cwd ? execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim() : readFileSync(resolve(dir,'.acceptance-sha'),'utf8').trim();
  const boot = Date.now();
  const child = spawn(process.execPath,['--import','tsx',
    ...(fault ? ['--import','./tests/support/scheduler-dispatch-barrier.ts'] : []),
    `src/entrypoints/${role}.ts`],{
    cwd:dir, env:{...hostEnv,...env,HOST:'127.0.0.1',PORT:String(port),TEST_TASK_DELAY_MS:String(delay),
      LOG_LEVEL:'info',TEST_SCHEDULER_BARRIER_TASK:fault?.taskId,TEST_SCHEDULER_BARRIER_STAGE:fault?.stage},
    stdio:['ignore','pipe','pipe','ipc'],
  });
  let barrier: {stage:string;delivery:Delivery}|undefined, stderr = '';
  child.on('message', message=> { barrier = message as typeof barrier; });
  child.stderr!.on('data', (chunk:Buffer) => { stderr=(stderr+chunk.toString()).slice(-1200); });
  createInterface({input:child.stdout!}).on('line',line=>{
    try { const event=JSON.parse(line) as typeof events[number]; if(event.event || event.msg) events.push(event); } catch { /* Non-log startup output. */ }
  });
  const exited = new Promise<{code:number|null;signal:NodeJS.Signals|null;at:number}>((resolve,reject)=>{
    child.once('error',reject); child.once('exit',(code,signal)=>resolve({code,signal,at:Date.now()}));
  });
  const request = async () => {
    try {
      const response=await fetch(`http://127.0.0.1:${port}/health/ready`,{signal:AbortSignal.timeout(2000)});
      await response.body?.cancel();return response.status;
    } catch { return 0; }
  };
  const stop = (signal:NodeJS.Signals='SIGTERM') => {
    if (child.exitCode===null && child.signalCode===null) child.kill(signal);
    return exited;
  };
  try {
    await waitFor(async() => {
      if (child.exitCode!==null || child.signalCode!==null) throw new Error('FIXTURE_PROCESS_EXITED '+stderr);
      expect(await request()).toBe(200);
    });
    const ready = Date.now();
    const owner = await waitFor(()=>{
      const id=events.find(log=>log.event==='service.started')?.service_instance_id;
      expect(id).toBeTruthy();
      return id!;
    });
    return { pid:child.pid,sha,boot,ready,owner,events,request,stop,exited,barrier:()=>barrier };
  } catch (error) { await stop('SIGKILL'); throw error; }
}
type Process = Awaited<ReturnType<typeof launch>>;

describe.skipIf(!enabled)('isolated Worker and Scheduler process acceptance',()=>{
  const postgres=process.env.TEST_DATABASE_MIGRATION_URL, redis=process.env.REDIS_QUEUE_URL;
  const isLoopback=(url:string|undefined)=>url && new URL(url).hostname==='127.0.0.1';
  let baseEnv:NodeJS.ProcessEnv, root:ReturnType<typeof poolFor>;
  let original:Record<string,unknown>;
  beforeAll(async()=>{
    if(!isLoopback(postgres)||!isLoopback(redis)||!/^\/huahuo_test_[a-f0-9]+$/u.test(new URL(postgres!).pathname)
      || Number(new URL(redis!).pathname.slice(1))<10)throw new Error('ISOLATED_TEST_DEPENDENCIES_REQUIRED');
    const migration=loadTestConfig('migrate',{DATABASE_URL:postgres});
    await migrate(migration); root=poolFor(migration);
    original=(await root.query('SELECT "values" FROM runtime_configuration WHERE singleton=true')).rows[0]!.values;
    await root.query(`UPDATE runtime_configuration SET "values"="values" || '{"tasks.concurrency.indexing":1}'::jsonb,
      revision=revision+1 WHERE singleton=true`);
    baseEnv={...testJwtEnv,APP_ENV:'test',APP_TOKEN_SECRET:'worker-process-fixture-'.repeat(3),
      APP_PUBLIC_BASE_URL:'http://127.0.0.1:3000',REDIS_QUEUE_URL:redis,REDIS_CACHE_URL:process.env.REDIS_CACHE_URL,
      WORKER_QUEUES:'indexing',TASK_LEASE_MS:String(lease),SCHEDULER_INTERVAL_MS:'100',
      METRICS_ENABLED:'false',PROCESSING_NODES_CLOUD_CONTROL_ENABLED:'false',
      RAG_PROVIDER_MODE:'disabled',BILLING_MODE:'development',ENABLE_DEMO_TASKS:'true',DATABASE_POOL_MAX:'4'};
  },20000);
  afterAll(async()=>{
    if(root) {
      if(original) await root.query('UPDATE runtime_configuration SET "values"=$1,revision=revision+1 WHERE singleton=true',[JSON.stringify(original)]);
      await root.end();
    }
  });
  async function harness() {
    const prefix='worker-process-'+randomUUID(), shared={...baseEnv,REDIS_KEY_PREFIX:prefix};
    const cfg = (role:Role|'api-server') => loadTestConfig(role,{...shared,DATABASE_URL:
      process.env['TEST_DATABASE_'+(role==='api-server'?'API':role.toUpperCase())+'_URL']});
    const apiPool=poolFor(cfg('api-server')),schedulerPool=poolFor(cfg('scheduler'));
    const publisher=new QueuePublisher(cfg('scheduler'));
    const service=new TaskService(apiPool,baseEnv.APP_TOKEN_SECRET!,new BillingService(apiPool,cfg('api-server')));
    const createUser=async()=>{
      const userId=await insertFixtureUser(root),sessionId=randomUUID(),workspaceId=randomUUID();
      await insertFixtureSession(root,userId,sessionId);
      await root.query("INSERT INTO workspaces(id,user_id,display_name,bootstrap_receipt_id) VALUES($1,$2,'process fixture',$3)",
        [workspaceId,userId,randomUUID()]);
      return {workspaceId,scope:{userId,sessionId,traceId:randomUUID()}};
    };
    const users={a:await createUser(),b:await createUser()}, processes:Process[]=[];
    const submit=async(user:Task['user']='a'):Promise<Task>=>{
      const {scope,workspaceId}=users[user],text='ordinary process acceptance '+randomUUID();
      const {task}=await service.create(scope,{workspaceId,text},randomUUID());
      return {id:task.taskId,user,text};
    };
    const start=async(role:Role,delay=0,dir=cwd,fault?:Fault)=>{
      const instance=await launch(role,dir,{...shared,DATABASE_URL:cfg(role).databaseUrl},delay,fault);
      processes.push(instance);
      return instance;
    };
    const attempts=async(task:Task)=>(await root.query<Attempt>(
      'SELECT owner,attempt_no,state,version FROM task_attempts WHERE task_id=$1 ORDER BY attempt_no',[task.id])).rows;
    const running=async(task:Task,owner?:string)=>waitFor(async()=>{
      const row=(await root.query<{lease_until:Date;lease_owner:string;state:string}>(
        'SELECT lease_until,lease_owner,state FROM tasks WHERE id=$1',[task.id])).rows[0]!;
      expect(row.state).toBe('running');
      if(owner)expect(row.lease_owner).toBe(owner);
      return row;
    });
    const done=async(tasks:Task[])=>{
      const ids=tasks.map(task=>task.id);
      await waitFor(async()=>{
        const done=(await root.query("SELECT id FROM tasks WHERE id=ANY($1::uuid[]) AND state='succeeded'",[ids])).rows;
        expect(done).toHaveLength(ids.length);
      },18000);
      const receipts=await root.query(`SELECT t.id,t.user_id,b.status,count(DISTINCT r.id)::int results,count(DISTINCT l.entry_id)::int commits
        FROM tasks t JOIN task_results r ON r.task_id=t.id JOIN credit_reservations b ON b.reservation_id=t.reservation_id
        JOIN credit_ledger_entries l ON l.reservation_id=b.reservation_id AND l.entry_type='commit'
        WHERE t.id=ANY($1::uuid[]) GROUP BY t.id,t.user_id,b.status`,[ids]);
      expect(receipts.rows).toHaveLength(ids.length);
      for(const task of tasks){
        const scope=users[task.user].scope;
        expect(receipts.rows).toContainEqual({id:task.id,user_id:scope.userId,status:'committed',results:1,commits:1});
        await expect(service.result(scope,task.id)).resolves.toMatchObject({digest:hash(task.text),byteCount:Buffer.byteLength(task.text)});
        const other=users[task.user==='a'?'b':'a'].scope;
        await expect(service.result(other,task.id)).rejects.toMatchObject({statusCode:404});
      }
    };
    const close=async()=>{
      await Promise.all(processes.map(p=>p.stop('SIGKILL')));
      await Promise.all([publisher.close(),apiPool.end(),schedulerPool.end()]);
    };
    return { start,submit,attempts,running,done,close,publisher,schedulerPool };
  }
  const stamp=(p:Process)=>({pid:p.pid,version:p.sha,owner:p.owner,ready:p.ready});
  const drain=async(p:Process)=>{
    const exit=p.stop();
    const at=await waitFor(()=>{
      const event=p.events.find(log=>log.msg==='Drain requested; instance is no longer ready');
      expect(event?.time).toBeDefined();return event!.time!;
    });
    expect(await p.request()).not.toBe(200);
    return {at,exit};
  };

  it.skipIf(!baseline)('T01 rolls an active old Worker to a new version while renewing the old lease',async()=>{
    const h=await harness();
    try {
      const scheduler=await h.start('scheduler'),old=await h.start('worker',4700,baseline!);
      const first=await h.submit(),active=await h.running(first,old.owner);
      const next=await h.start('worker',0);
      expect(next.sha).not.toBe(old.sha);
      const retiring=await drain(old);
      const second=await h.submit('b');
      const renewed=await waitFor(async()=>{
        const row=await h.running(first,old.owner);
        expect(row.lease_until.getTime()).toBeGreaterThan(active.lease_until.getTime());
        return row;
      });
      await h.done([first,second]);
      const exit=await retiring.exit;
      expect(exit.code).toBe(0);
      expect(exit.at).toBeGreaterThan(next.ready);
      expect(await h.attempts(first)).toMatchObject([{owner:old.owner,attempt_no:1,state:'succeeded'}]);
      expect(await h.attempts(second)).toMatchObject([{owner:next.owner,attempt_no:1,state:'succeeded'}]);
      report('T01',{scheduler:stamp(scheduler),old:stamp(old),next:stamp(next),drainedAt:retiring.at,exitedAt:exit.at,
        leaseUntil:[active.lease_until,renewed.lease_until],tasks:[first.id,second.id]});
    }finally{await h.close();}
  },30000);

  it.skipIf(!baseline)('T02 replaces two busy old Workers one at a time while remaining instances keep consuming',async()=>{
    const h=await harness();
    let busyPeak=0,pgPeak=0;let observer:ReturnType<typeof setInterval>|undefined;
    try {
      const scheduler=await h.start('scheduler');
      const oldA=await h.start('worker',4400,baseline!);
      const first=await h.submit(); await h.running(first,oldA.owner);
      const oldB=await h.start('worker',4400,baseline!);
      const second=await h.submit('b'); await h.running(second,oldB.owner);
      const tasks=[first,second];
      const measure=async()=>{
        const connections=(await root.query("SELECT count(*)::int n FROM pg_stat_activity WHERE datname=current_database() AND application_name='huahuo-worker'")).rows[0]!.n;
        const running=(await root.query("SELECT count(*)::int n FROM tasks WHERE id=ANY($1::uuid[]) AND state='running'",[tasks.map(t=>t.id)])).rows[0]!.n;
        busyPeak=Math.max(busyPeak,running);pgPeak=Math.max(pgPeak,connections);
      };
      await measure();
      observer=setInterval(()=>{void measure().catch(()=>undefined);},80);
      const freshA=await h.start('worker',4000);
      expect(freshA.sha).not.toBe(oldA.sha);
      const retiredA=await drain(oldA);
      for(let i=0;i<5;i++)tasks.push(await h.submit(i%2?'b':'a'));
      expect((await retiredA.exit).code).toBe(0);
      const overlapping=await waitFor(async()=>{
        const active=(await root.query<{id:string}>("SELECT id FROM tasks WHERE id=ANY($1::uuid[]) AND state='running' AND lease_owner=$2",[tasks.map(t=>t.id),oldB.owner])).rows[0];
        expect(active).toBeDefined();
        return active!.id;
      });
      const freshB=await h.start('worker',0);
      const retiredB=await drain(oldB);
      const queued=await h.submit('b'); tasks.push(queued);
      expect((await retiredB.exit).code).toBe(0);
      await h.done(tasks);
      expect((await h.attempts(first))[0]!.owner).toBe(oldA.owner);
      expect((await h.attempts(second))[0]!.owner).toBe(oldB.owner);
      for(const process of [oldA,oldB]){
        const stopped=process.events.find(log=>log.msg==='Drain requested; instance is no longer ready')!.time!;
        const last=process.events.filter(log=>log.event==='task.step.started').at(-1)?.time;
        expect(last).toBeLessThanOrEqual(stopped);
      }
      const owners=(await Promise.all(tasks.map(task=>h.attempts(task)))).flat().map(a=>a.owner);
      expect(new Set(owners)).toEqual(new Set([oldA.owner,oldB.owner,freshA.owner,freshB.owner]));
      expect(busyPeak).toBeGreaterThanOrEqual(2);
      report('T02',{scheduler:stamp(scheduler),workers:[oldA,oldB,freshA,freshB].map(stamp),
        exitedAt:[(await retiredA.exit).at,(await retiredB.exit).at],drainedAt:[retiredA.at,retiredB.at],
        lastClaimAt:[oldA,oldB].map(p=>p.events.filter(log=>log.event==='task.step.started').at(-1)?.time),
        overlapping,busyPeak,pgPeak,tasks:tasks.map(t=>t.id)});
    }finally{if(observer)clearInterval(observer);await h.close();}
  },40000);

  it('T03 expands 1→3→1 with fixed per-process concurrency and independent billing',async()=>{
    const h=await harness();
    try {
      const scheduler=await h.start('scheduler'),one=await h.start('worker',3100);
      const tasks=[await h.submit()]; await h.running(tasks[0]!,one.owner);
      const [two,three]=await Promise.all([h.start('worker',3100),h.start('worker',3100)]);
      tasks.push(await h.submit('b'),await h.submit());
      const owners=(await Promise.all(tasks.slice(1).map(task=>h.running(task)))).map(row=>row.lease_owner);
      expect(new Set(owners)).toEqual(new Set([two.owner,three.owner]));
      const departing=await Promise.all([drain(two),drain(three)]);
      const next=await h.submit('b'); tasks.push(next);
      await h.done(tasks);
      expect(await h.attempts(next)).toMatchObject([{owner:one.owner,state:'succeeded',attempt_no:1}]);
      const exits=await Promise.all(departing.map(value=>value.exit));
      expect(exits.map(value=>value.code)).toEqual([0,0]);
      report('T03',{scheduler:stamp(scheduler),workers:[one,two,three].map(stamp),
        exitedAt:exits.map(x=>x.at),tasks:tasks.map(t=>t.id)});
    }finally{await h.close();}
  },30000);

  it('T04 reacquires a running ordinary task after its actual process receives SIGKILL',async()=>{
    const h=await harness();
    try{
      const scheduler=await h.start('scheduler'),old=await h.start('worker',5000);
      const task=await h.submit();await h.running(task,old.owner);
      expect((await old.stop('SIGKILL')).signal).toBe('SIGKILL');
      const survivor=await h.start('worker');
      await h.done([task]);
      const attempts=await h.attempts(task);
      expect(attempts).toMatchObject([{owner:old.owner,attempt_no:1,state:'abandoned'},{owner:survivor.owner,attempt_no:2,state:'succeeded'}]);
      report('T04',{scheduler:stamp(scheduler),workers:[old,survivor].map(stamp),task:task.id,attempts});
    }finally{await h.close();}
  },25000);

  it.each(['before','after'] as const)('T08 restarts the unique Scheduler %s Redis accepts an unconfirmed delivery',async stage=>{
    const h=await harness();
    try{
      const task=await h.submit();
      await root.query("UPDATE task_outbox SET available_at=now()+interval '5 minutes' WHERE task_id=$1",[task.id]);
      const old=await h.start('scheduler',0,cwd,{taskId:task.id,stage});
      await root.query('UPDATE task_outbox SET available_at=now() WHERE task_id=$1',[task.id]);
      const marker=await waitFor(()=>{
        expect(old.barrier()).toMatchObject({stage,delivery:{task_id:task.id}});
        return old.barrier()!;
      });
      const id=marker.delivery.id,queue=h.publisher.queues.get('indexing')!;
      const outbox=async()=>(await root.query('SELECT status,attempts,lease_owner FROM task_outbox WHERE id=$1',[id])).rows[0];
      expect(await outbox()).toMatchObject({status:'delivering',attempts:1,lease_owner:old.owner});
      expect(Boolean(await queue.getJob(id))).toBe(stage==='after');
      expect((await old.stop('SIGKILL')).signal).toBe('SIGKILL');

      const next=await h.start('scheduler');
      await waitFor(async()=>expect(await outbox()).toMatchObject({status:'sent',attempts:2,lease_owner:null}),13500);
      expect((await queue.getJobs(['waiting','active'])).filter(job=>job.data.taskId===task.id).map(job=>job.id)).toEqual([id]);
      expect(await createTaskScheduler(h.schedulerPool,h.publisher,old.owner).acknowledge(marker.delivery)).toBe(false);
      const worker=await h.start('worker');
      await h.done([task]);
      const duplicate=await queue.add('execute',{taskId:task.id},{jobId:randomUUID()});
      await waitFor(async()=>expect(await duplicate.getState()).toBe('completed'));
      await h.done([task]);
      expect(await h.attempts(task)).toMatchObject([{owner:worker.owner,attempt_no:1,state:'succeeded'}]);
      report('T08',{stage,old:stamp(old),next:stamp(next),worker:stamp(worker),task:task.id,outbox:id,deliveryAttempts:2});
    }finally{await h.close();}
  },32000);
});
