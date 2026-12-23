import { createTestTaskEngine } from '../support/task-engine.js';
import { EventEmitter } from 'node:events';
import type pg from 'pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SpanExporter, ReadableSpan } from '@opentelemetry/sdk-trace';
import { ApplicationTelemetry, currentTelemetryFields, withTelemetryRuntime, withTraceContext } from '../../src/observability/telemetry.js';
import { withApplicationMetrics, type TaskMetrics } from '../../src/plugins/metrics.js';
import { transaction } from '../../src/modules/identity/store.js';
import { finalizeTaskTx, type TerminalOutcome } from '../../src/modules/tasks/lifecycle.js';
import { enqueueIntent, funAsrTaskKind, type TaskRow } from '../../src/modules/tasks/model.js';
import { type Attempt } from '../../src/modules/tasks/engine.js';
import { taskLogFields, withTaskTrace } from '../../src/modules/tasks/observability.js';
import { createTaskScheduler } from '../../src/apps/task-workflows.js';
import { ParserExecutionDeferred } from '../../src/lib/document-parser-machine/index.js';
import { ManagedDocumentExtractor } from '../../src/modules/ingestion/document-extraction.js';
import { encodeDocumentReference } from '../../src/modules/ingestion/document-reference.js';
import { canonical, digest } from '../../src/lib/crypto.js';
import { createErrorSerializer } from '../../src/lib/error-log.js';
import { currentTaskId } from '../../src/lib/trace.js';
import { ServiceHttpClient } from '../../src/integrations/http-client.js';
import { sampleExtraction } from '../support/document-extraction.js';
import { config } from '../helpers.js';
import type { StoragePort } from '../../src/modules/storage/port.js';

afterEach(()=>vi.useRealTimers());
const parent={traceparent:'00-1234567890abcdef1234567890abcdef-1234567890abcdef-01',tracestate:'fixture=accepted'};
function task():TaskRow{return {
 id:'12345678-1234-1234-1234-123456789abc',user_id:'user',workspace_id:'workspace',kind:'file-document.parse',queue:'extraction',input_id:null,
 state:'running',version:1,attempt_no:1,resume_count:0,max_attempts:3,lease_owner:'worker',reservation_id:null,
 trace_id:'original-correlation',trace_context:null,lease_until:new Date(Date.now()+60000),external_state:'none',result_id:null,
 error_code:null,retryable:false,event_sequence:0,created_at:new Date('2001-01-01'),updated_at:new Date(),
};}
function fixture(){
 const row=task(),recordTaskAttempt=vi.fn(),recordTaskTerminal=vi.fn(),metrics:TaskMetrics={recordTaskAttempt,recordTaskTerminal};
 let live=true,commitFails=false,updateMatches=true;
 const query=vi.fn(async(sql:string,_values?:unknown[])=>{
  void _values;
  if(sql==='COMMIT'&&commitFails)throw Error('COMMIT_FAILED');
  if(sql.includes('WITH locked AS MATERIALIZED'))return {rowCount:live?1:0,rows:live?[row]:[]};
  if(sql.includes('AS elapsed_seconds'))return {rowCount:updateMatches?1:0,rows:updateMatches?[{elapsed_seconds:7.25}]:[]};
  return {rowCount:1,rows:[]};
 });
 const release=vi.fn(),client=Object.assign(new EventEmitter(),{query,release}) as unknown as pg.PoolClient;
 const pool={connect:vi.fn(async()=>client),query} as unknown as pg.Pool;
 const attempt:Attempt={task:row,owner:'worker',version:1,attempt:1};
 return {row,query,pool,attempt,release,metrics,recordTaskAttempt,recordTaskTerminal,
  setLive:(value:boolean)=>{live=value;},failCommit:()=>{commitFails=true;},missUpdate:()=>{updateMatches=false;}};
}

describe('durable task trace metadata',()=>{
 it('captures only canonical W3C carrier in the existing outbox SQL, never correlation IDs',async()=>{
  const query=vi.fn(async()=>({rowCount:1,rows:[]})),tx={query} as unknown as pg.PoolClient;
  await withTraceContext({...parent,authorization:'private'},()=>enqueueIntent(tx,'task-id',123));
  expect(query).toHaveBeenCalledOnce();
  const [sql,values]=query.mock.calls[0] as unknown as [string,unknown[]];
  expect(sql).toContain('producer_context AS');
  expect(sql).toContain('attempt_no=0 AND trace_context IS NULL');
  expect(sql).toContain('INSERT INTO task_outbox');
  expect(values.slice(0,2)).toEqual([['task-id'],123]);
  expect(JSON.parse(String(values[2]))).toEqual(parent);
  await withTraceContext({traceparent:'invalid',tracestate:'private'},()=>enqueueIntent(tx,'legacy-id'));
  expect((query.mock.calls[1] as unknown as [string,unknown[]])[1][2]).toBeNull();
 });
 it('restores the producer after a restarted consumer and uses a new child for every retry',async()=>{
  const spans:ReadableSpan[]=[],exporter:SpanExporter={export(items,done){spans.push(...items);done({code:0});},shutdown:async()=>{},forceFlush:async()=>{}};
  const runtime=new ApplicationTelemetry({env:'test',service:'fixture',role:'worker',version:'fixture',service_instance_id:'worker-instance'},{exporter});
  try{
   const a:Attempt={task:{...task(),trace_context:JSON.parse(JSON.stringify(parent))},owner:'restarted-worker',version:2,attempt:2};
   const first=await withTelemetryRuntime(runtime,()=>withTaskTrace(a,async()=>taskLogFields(a)));
   const second=await withTelemetryRuntime(runtime,()=>withTaskTrace({...a,attempt:3},async()=>taskLogFields({...a,attempt:3})));
   expect(first).toMatchObject({taskId:a.task.id,kind:a.task.kind,queue:'extraction',attempt:2,traceId:'original-correlation',trace_id:'1234567890abcdef1234567890abcdef'});
   expect(first.span_id).toMatch(/^[a-f0-9]{16}$/);expect(second.span_id).not.toBe(first.span_id);
   expect(currentTelemetryFields()).toEqual({});
   await runtime.provider.forceFlush();
   expect(spans).toHaveLength(2);
   for(const span of spans){expect(span.name).toBe('task.process');expect(span.parentSpanContext?.spanId).toBe('1234567890abcdef');}
   expect(JSON.stringify(spans.map(span=>span.attributes))).not.toContain(a.task.id);
  }finally{await runtime.shutdown();}
 });
 it('starts an unparented trace for old NULL tasks instead of treating correlation as a span parent',async()=>{
  const a:Attempt={task:task(),owner:'worker',version:1,attempt:1};
  const result=await withTraceContext(parent,()=>withTaskTrace(a,async()=>taskLogFields(a)));
  expect(result.traceId).toBe('original-correlation');
  expect(result.trace_id).toMatch(/^[a-f0-9]{32}$/);
  expect(result.trace_id).not.toBe(parent.traceparent.split('-')[1]);
 });
});

it('retains the original network failure and task correlation when a completed parser receipt fails document write-back',async()=>{
 const row={...task(),workspace_id:null,attempt_no:4,resume_count:3};
 const attempt:Attempt={task:row,owner:'worker',version:1,attempt:4};
 const source={url:'urn:uuid:fixture',fileName:'fixture.pdf',mimeType:'application/pdf'};
 const snapshot={sourceResourceId:'resource',parseRunId:row.id};
 const fingerprint=digest(canonical({sourceUrl:source.url,fileName:source.fileName,mime:source.mimeType,...snapshot}));
 const requestId=row.id+':parse:1',jobId='fixture-job';
 const reference=encodeDocumentReference({phase:'job',requestId,fingerprint,jobId,receiptAttempt:attempt.attempt});
 attempt.task.external_reference=reference;
 const receipt={task_id:row.id,fingerprint,job_id:jobId,terminal_state:'completed',consumed:false,expired:false,result:sampleExtraction()};
 const query=vi.fn(async(sql:string)=>{
  if(sql.includes('WITH locked AS MATERIALIZED'))return {rows:[row],rowCount:1};
  if(sql.includes('FROM tasks WHERE id='))return {rows:[{external_reference:reference}],rowCount:1};
  if(sql.includes('FROM document_parse_callbacks'))return {rows:[receipt],rowCount:1};
  if(sql.includes('FROM processing_node_assignments'))return {rows:[{settled:true,snapshot:{}}],rowCount:1};
  return {rows:[],rowCount:1};
 });
 const client=Object.assign(new EventEmitter(),{query,release:vi.fn()});
 const pool={connect:async()=>client,query} as unknown as pg.Pool;
 const cfg=config('worker'),serialize=createErrorSerializer(cfg);
 const runtime=new ApplicationTelemetry({env:'test',service:'fixture',role:'worker',version:'fixture',service_instance_id:'worker-instance'});
 const info=vi.fn();
 runtime.setLogger({info});
 const extractor=new ManagedDocumentExtractor(pool,cfg,{} as StoragePort);
 const networkCause=Object.assign(new Error('connect ECONNREFUSED'),{code:'ECONNREFUSED'});
 const failure=new TypeError('fetch failed',{cause:networkCause});
 const http=new ServiceHttpClient({dependency:'manticore',fetchImpl:vi.fn<typeof fetch>().mockRejectedValue(failure)});
 try{
  await withTelemetryRuntime(runtime,()=>withTaskTrace(attempt,async()=>{
   const error=await extractor.parse(attempt,source,snapshot,{
    open:async()=>{throw Error('The completed parser receipt should be reused');},
    prepareSave:async()=>{await http.request('http://fixture.local/bulk', {method:'POST'}, {timeoutMs:1000,operation:'bulk'},async()=>undefined);},
    save:async()=>{throw Error('Cannot publish an unwritten document');},
   }).catch((error:unknown)=>error);
   expect(error).toMatchObject({code:'DOCUMENT_EXTRACTION_UNKNOWN',retryable:true,cause:failure});
   expect(serialize(error)).toMatchObject({code:'DOCUMENT_EXTRACTION_UNKNOWN',cause:{type:'TypeError',message:'fetch failed',cause:{code:'ECONNREFUSED'}}});
   expect(taskLogFields(attempt)).toMatchObject({taskId:row.id,traceId:row.trace_id,stage:'document_write_back',retryAttempt:1,resumeCount:3});
  }));
  expect(info).toHaveBeenCalledWith(expect.objectContaining({
   event:'http.client.completed',dependency:'manticore',operation:'bulk',outcome:'network_error',
   taskId:row.id,traceId:row.trace_id,err:failure,
  }),'Outbound request completed');
  expect(currentTaskId()).toBeUndefined();
 }finally{await extractor.close();await runtime.shutdown();}
});

describe('terminal observations follow the actual committed transition',()=>{
 it('delegates ASR failures so asset and allocation state can settle with the task',async()=>{
  const f=fixture();
  f.attempt.task.kind=funAsrTaskKind;
  const fail=vi.fn(async()=>true);
  const engine=createTestTaskEngine(f.pool, 60000, { metrics: f.metrics, asr: {execute:async()=>false,fail} });
  expect(await engine.fail(f.attempt,'TEMPORARY_PROVIDER_FAILURE',true)).toBe(true);
  expect(fail).toHaveBeenCalledExactlyOnceWith(f.attempt,'TEMPORARY_PROVIDER_FAILURE',true);
  expect(f.query).not.toHaveBeenCalled();
 });
 it.each<TerminalOutcome>([{state:'succeeded',resultId:'result'},{state:'failed',errorCode:'FAILED',retryable:false},{state:'cancelled'}])('counts $state after COMMIT using DB-returned duration',async outcome=>{
  const f=fixture();
  f.recordTaskTerminal.mockImplementation(()=>{expect(f.query.mock.calls.at(-1)?.[0]).toBe('COMMIT');expect(f.release).toHaveBeenCalledOnce();});
  await withApplicationMetrics(f.metrics,()=>transaction(f.pool,async tx=>{
   await finalizeTaskTx(tx,f.row,outcome);expect(f.recordTaskTerminal).not.toHaveBeenCalled();
  }));
  expect(f.recordTaskTerminal).toHaveBeenCalledExactlyOnceWith(f.row.kind,outcome.state,7.25);
   const update=f.query.mock.calls.find(([sql])=>sql.includes('AS elapsed_seconds'))?.[0];
  expect(update).toContain('clock_timestamp()-created_at');
  expect(f.query.mock.calls.filter(([sql])=>sql.trimStart().startsWith('SELECT')&&!sql.includes('pg_notify'))).toEqual([]);
 });
 it.each(['rollback','commit','stale'] as const)('does not count an uncommitted %s transition',async failure=>{
  const f=fixture();if(failure==='commit')f.failCommit();if(failure==='stale')f.missUpdate();
  await expect(withApplicationMetrics(f.metrics,()=>transaction(f.pool,async tx=>{
   await finalizeTaskTx(tx,f.row,{state:'cancelled'});if(failure==='rollback')throw Error('BUSINESS_ROLLBACK');
  }))).rejects.toThrow();
  expect(f.recordTaskTerminal).not.toHaveBeenCalled();
 });
 it('keeps the committed business result when the terminal observer fails',async()=>{
  const f=fixture();f.recordTaskTerminal.mockImplementation(()=>{throw Error('METRICS_FAILED');});
  await expect(withApplicationMetrics(f.metrics,()=>transaction(f.pool,async tx=>{await finalizeTaskTx(tx,f.row,{state:'cancelled'});return 'committed';}))).resolves.toBe('committed');
 });
 it('inherits background metrics through the restored trace and nested engine transaction',async()=>{
  const f=fixture();f.attempt.task.trace_context=parent;
  const engine=createTestTaskEngine(f.pool);
  await withApplicationMetrics(f.metrics,()=>withTaskTrace(f.attempt,async()=>{
   expect(await engine.finish(f.attempt,'committed',0)).toBe(true);
  }));
  expect(f.recordTaskTerminal).toHaveBeenCalledExactlyOnceWith(f.row.kind,'succeeded',7.25);
 });
 it('keeps a recorded attempt successful if either metric observer throws',async()=>{
  const f=fixture();f.recordTaskTerminal.mockImplementation(()=>{throw Error('TERMINAL_METRIC_FAILED');});
  f.recordTaskAttempt.mockImplementation(()=>{throw Error('ATTEMPT_METRIC_FAILED');});
  const engine=createTestTaskEngine(f.pool, 60000, { metrics: f.metrics });
  await expect(engine.finish(f.attempt,'committed',0)).resolves.toBe(true);expect(f.attempt.stepOutcome).toBe('recorded');
 });
 it('keeps attempt counters distinct from a deferred step and stale lease',async()=>{
  const f=fixture(),rag={execute:async()=>{throw new ParserExecutionDeferred('external',1000);}};
  const engine=createTestTaskEngine(f.pool, 60000, { fileExtraction: rag, metrics: f.metrics });
  expect(await engine.execute(f.attempt)).toBe(false);expect(f.attempt.stepOutcome).toBe('deferred');
  expect(f.recordTaskAttempt).not.toHaveBeenCalled();expect(f.recordTaskTerminal).not.toHaveBeenCalled();
  f.setLive(false);expect(await engine.finish(f.attempt,'late',0)).toBe(false);expect(f.attempt.stepOutcome).toBe('stale');
  expect(f.recordTaskAttempt).not.toHaveBeenCalled();expect(f.recordTaskTerminal).not.toHaveBeenCalled();
 });
 it('records a retry attempt without calling it a terminal failure',async()=>{
  const f=fixture(),engine=createTestTaskEngine(f.pool, 60000, { metrics: f.metrics });
  expect(await engine.fail(f.attempt,'TEMPORARY',true)).toBe(true);expect(f.attempt.stepOutcome).toBe('retry_scheduled');
  expect(f.recordTaskAttempt).toHaveBeenCalledExactlyOnceWith(f.row.kind,'failure');expect(f.recordTaskTerminal).not.toHaveBeenCalled();
 });
});

it('reuses one low-frequency backlog query and clears empty queue gauges',async()=>{
 vi.useFakeTimers();vi.setSystemTime(new Date('2026-11-17'));
 const query=vi.fn().mockResolvedValueOnce({rows:[{count:2,dueCount:1,oldestDueSeconds:30,queues:[{queue:'extraction',pendingCount:3,oldestWaitingSeconds:12.5}],dedicated:[{queue:'voiceprint.match-transcript',pendingCount:2,oldestWaitingSeconds:90}]}]})
  .mockResolvedValueOnce({rows:[{count:0,age:0,queues:[],dedicated:[]}]});
 const observeTaskBacklog=vi.fn(),scheduler=createTaskScheduler({query} as unknown as pg.Pool,{publish:async()=>{}},'owner',30000,{recordTaskAttempt:vi.fn(),observeTaskBacklog});
 expect((await scheduler.backlog()).queues.find(row=>row.queue==='extraction')).toMatchObject({pendingCount:3,oldestWaitingSeconds:12.5});
 await scheduler.backlog();expect(query).toHaveBeenCalledOnce();expect(observeTaskBacklog).toHaveBeenCalledTimes(7);
 expect(observeTaskBacklog).toHaveBeenCalledWith('voiceprint.match-transcript',{queue:'voiceprint.match-transcript',pendingCount:2,oldestWaitingSeconds:90});
 await vi.advanceTimersByTimeAsync(10000);await scheduler.backlog();expect(query).toHaveBeenCalledTimes(2);
 expect(observeTaskBacklog).toHaveBeenLastCalledWith('maintenance',{queue:'maintenance',pendingCount:0,oldestWaitingSeconds:0});
 expect(observeTaskBacklog).toHaveBeenCalledWith('extraction',{queue:'extraction',pendingCount:0,oldestWaitingSeconds:0});
 const sql=query.mock.calls[0]?.[0] as string;expect(sql).toContain("t.state IN ('queued','retry_scheduled') AND t.external_state='none'");expect(sql).toContain('t.available_at<=now()');expect(sql).toContain('GROUP BY queue');
});
