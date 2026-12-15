import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { createTaskWorkers } from '../../src/apps/worker.js';
import { createTaskScheduler } from '../../src/apps/task-workflows.js';
import { QueuePublisher } from '../../src/modules/tasks/publisher.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { acceptanceConfig, percentile } from '../support/rag-acceptance-fixtures.js';
import { launchReplica, localRequest, openLoad } from '../support/rag-acceptance-load.js';
import { fixtureScopeHeaders, insertFixtureSession, insertFixtureUser } from './jwt-fixture.js';

const paragraph='检索容量验收资料。观测主题为仓储系统的库存校验与离线索引刷新。订单确认后需要核对库位和批次，并记录曾经发布的索引版本。';
const body=Array.from({length:52},(_,i)=>(i+1)+' '+paragraph).join('\n\n');
const word='warehousecapacityfixture';
const anchorWord='warehouseanchorfixture';
const rounds=[
  {phase:'read',read:98,write:0,seconds:80},
  {phase:'write',read:0,write:4,seconds:80},
  {phase:'mixed',read:98,write:3.5,seconds:80},
] as const;
const slots = Number(process.env.TEST_RAG_INDEXING_SLOTS ?? 4);
type Doc = {id:string};
type Hits={mode:string;results:{documentKey:string;content?:string}[]};

it.skipIf(process.env.TEST_RAG_ACCEPTANCE!=='true')('measures fixed keyword read, write and mixed load with one Scheduler and one Worker',async()=>{
  const storage=await mkdtemp(join(tmpdir(),'rag-keyword-capacity-')),prefix='rag-keyword-'+randomUUID();
  const schedulerConfig=acceptanceConfig('scheduler',storage,prefix),workerConfig=acceptanceConfig('worker',storage,prefix);
  const root=poolFor(acceptanceConfig('migrate',storage,prefix)),schedulerPool=poolFor(schedulerConfig),workerPool=poolFor(workerConfig);
  const previous=(await root.query('SELECT "values" FROM runtime_configuration WHERE singleton=true')).rows[0]!.values;
  expect([4,6]).toContain(slots);
  await root.query(`
    UPDATE runtime_configuration SET "values"="values" || $1::jsonb,
    revision=revision+1 WHERE singleton=true`,
    [JSON.stringify({'tasks.concurrency.indexing':slots,'rag.embeddingBatchSize':20})]);
  const publisher=new QueuePublisher(schedulerConfig),scheduler=createTaskScheduler(schedulerPool,publisher);
  const workers=createTaskWorkers(workerPool,workerConfig);
  const background=new AbortController();
  const scheduling=(async()=>{
    while(!background.signal.aborted){
      await scheduler.tick(()=>background.signal.aborted);
      await wait(schedulerConfig.schedulerIntervalMs,undefined,{signal:background.signal});
    }
  })().catch(error=>{
    if(!background.signal.aborted)background.abort(error);
  });
  async function tenant(){
    const userId=await insertFixtureUser(root),workspaceId=randomUUID(),sessionId=randomUUID();
    const token=await insertFixtureSession(root,userId,sessionId);
    await root.query(`INSERT INTO workspaces(id,user_id,display_name,is_default,bootstrap_receipt_id)
      VALUES($1,$2,'RAG capacity sample',true,$3)`,[workspaceId,userId,randomUUID()]);
    return {userId,headers:fixtureScopeHeaders(token)};
  }
  let replica: Awaited<ReturnType<typeof launchReplica>>|undefined;
  try{
    replica=await launchReplica(storage,prefix);
    const server=replica;
    await vi.waitFor(()=>{expect(workers.healthy()).toBe(true);expect(workers.workers[0]?.concurrency).toBe(slots);},{timeout:10000});
    const failedRounds:string[]=[];
    for(const {phase,read,write,seconds} of rounds){
      const {userId,headers}=await tenant();
      const upload=(text:string)=>localRequest<Doc>(server.url,'/api/v1/text-ingestions',
        {...headers,'idempotency-key':randomUUID()},{source_type:'MANUAL_INPUT',raw_content:text});
      const search=(query:string,doc?:string)=>localRequest<Hits>(server.url,'/api/v1/kb/documents/query',headers,
        {query,mode:'keyword',...(doc?{documentKey:doc}:{}),topK:doc?3:5});
      const anchor=(await upload(anchorWord+' baseline evidence')).data!;
      expect(anchor.id).toBeTruthy();
      const checkHit=async(needle:string,id:string,scope:boolean)=>{
        const reply=await search(needle,scope?id:undefined),hits=reply.data?.results??[];
        const expected=reply.data?.mode==='keyword'&&hits.some(hit=>hit.documentKey===id&&hit.content?.includes(needle));
        const wrongScope=scope&&hits.some(hit=>hit.documentKey!==id);
        return {group:scope?'scoped':'broad',status:reply.status,code:reply.code,expected,wrongScope};
      };
      await vi.waitFor(async()=>expect(await checkHit(anchorWord,anchor.id,true)).toMatchObject({status:200,expected:true}),{timeout:20000,interval:100});
      await server.command('reset');
      const ids:string[]=[], started=performance.now(), queueSamples:number[]=[];
      const backlog=async()=>{
        const {rows:[count]}=await root.query<{n:number}>(`SELECT count(*)::int n FROM text_ingestion_jobs
          WHERE created_by=$1 AND id<>$2 AND ingest_status IN ('pending','parsing','chunking')`,[userId,anchor.id]);
        return count!.n;
      };
      const reads=read?openLoad(read,seconds,i=>checkHit(anchorWord,anchor.id,i%4===0)):undefined;
      const writes=write?openLoad(write,seconds,async i=>{
        const reply=await upload(word+' '+i+'\n\n'+body);
        if(reply.data?.id)ids.push(reply.data.id);
        return {group:'new_text',status:reply.status,code:reply.code,expected:!!reply.data?.id};
      }):undefined;
      const sampled=(async()=>{
        if(!write)return;
        for(let interval=1;interval<=4;interval++){
          await wait(Math.max(0,started+seconds*1000*interval/4-performance.now()));
          queueSamples.push(await backlog());
        }
      })();
      const [readStats,writeStats]=await Promise.all([reads,writes,sampled]);
      const saved=await vi.waitFor(async()=>{
        if(background.signal.aborted)throw background.signal.reason;
        const result=await root.query<{id:string;lag_ms:number|null;chunks:number|null;state:string}>(`
          SELECT j.id,extract(epoch FROM b.updated_at-j.created_at)::float*1000 AS lag_ms,b.chunk_count AS chunks,j.ingest_status AS state
          FROM text_ingestion_jobs j LEFT JOIN kb_document_keyword_builds b ON b.source_id=j.id AND b.task_id=j.current_task_id AND b.published
          WHERE j.created_by=$1 AND j.id<>$2`,[userId,anchor.id]);
        expect(result.rows.filter(row=>row.state==='success'||row.state==='failed')).toHaveLength(ids.length);
        return result.rows;
      },{timeout:45000,interval:100});
      const completed=saved.filter(row=>row.state==='success'&&row.chunks!==null&&row.lag_ms!==null);
      const elapsed=Math.max(seconds,(performance.now()-started)/1000);
      const chunks=completed.reduce((sum,row)=>sum+row.chunks!,0);
      const corpus=completed.filter((_,i)=>i%Math.max(1,Math.floor(completed.length/10))===0).slice(0,10);
      const visible=await Promise.all(corpus.map(doc=>checkHit(word,doc.id,true)));
      const publishP95=percentile(completed.map(row=>row.lag_ms!),0.95);
      const passed=(!readStats||(readStats.offeredRate>=0.99*read&&readStats.good>=0.99*Math.round(read*seconds)&&(readStats.p95??Infinity)<=500))
        &&(!writeStats||(writeStats.offeredRate>=0.99*write&&writeStats.good>=0.99*Math.round(write*seconds)&&(writeStats.p95??Infinity)<=500
          &&completed.length===ids.length&&(publishP95??Infinity)<=5000&&queueSamples[3]!-queueSamples[1]!<=4&&visible.every(hit=>hit.expected)));
      console.log(JSON.stringify({benchmark:'worker-scheduler-rag-keyword',phase,read,write,seconds,bodyBytes:Buffer.byteLength(word+' 0\n\n'+body),
        bodyCharacters:(word+' 0\n\n'+body).length,workers:1,concurrency:slots,batchSize:20,schedulers:1,readStats,writeStats,
        queueSamples,accepted:ids.length,published:completed.length,chunks,chunksPerDocument:chunks/Math.max(1,completed.length),
        publishedPerSecond:Math.round(100*completed.length/elapsed)/100,chunksPerSecond:Math.round(chunks/elapsed),
        publishP95,visible:visible.filter(hit=>hit.expected).length,sampled:visible.length,passed,server:await server.command('snapshot')}));
      expect(readStats?.wrongScope??0).toBe(0);
      expect(visible.filter(hit=>hit.wrongScope)).toEqual([]);
      expect(await backlog()).toBe(0);
      if(!passed)failedRounds.push(phase);
    }
    expect(failedRounds).toEqual([]);
  }finally{
    background.abort();
    await scheduling;
    await Promise.allSettled([replica?.close(),workers.close(),publisher.close()]);
    await root.query('UPDATE runtime_configuration SET "values"=$1,revision=revision+1 WHERE singleton=true',[JSON.stringify(previous)]);
    await Promise.allSettled([root.end(),schedulerPool.end(),workerPool.end()]);
    await rm(storage,{recursive:true,force:true});
  }
},380000);
