import { fork } from 'node:child_process';
import { once } from 'node:events';
import { performance } from 'node:perf_hooks';
import { setTimeout as wait } from 'node:timers/promises';
import { bump,percentile } from './rag-acceptance-fixtures.js';

type Stats={
  pgCalls:number;pgPointChecks:number;pgWaitPeak:number;sdkSearches:number;sdkAnalyses:number;modelCalls:number;
  candidates:number;originBytes:number;limits:Record<string,number>;stops:Record<string,number>;
  rssPeak:number;modelPeak:number;eventLoopP99:number;
};
type Message={ready?:string;failed?:boolean;id?:number}&Partial<Stats>;

export async function launchReplica(storage:string,prefix:string){
  const child=fork('tests/support/rag-acceptance-api.ts',[],{execArgv:['--import','tsx'],stdio:['ignore','ignore','inherit','ipc'],
    env:{...process.env,TEST_RAG_STORAGE:storage,TEST_RAG_QUEUE_PREFIX:prefix}});
  const ended=once(child,'exit');
  let id=0;
  const message=async (matches:(payload:Message)=>boolean)=>{
    const timeout=AbortSignal.timeout(20_000);
    for(;;){
      const [payload]=await Promise.race([once(child,'message',{signal:timeout}),ended.then(()=>{throw new Error('RAG_ACCEPTANCE_REPLICA_EXITED');})]) as [Message];
      if(payload.failed)throw new Error('RAG_ACCEPTANCE_REPLICA_FAILED');
      if(matches(payload))return payload;
    }
  };
  const command=async (type:'reset'|'snapshot',delay?:number)=>{
    const request=++id;
    const response=message(payload=>payload.id===request);
    child.send({type,id:request,delay});
    return await response as Stats;
  };
  const close=async()=>{
    if(child.connected)child.send({type:'stop'});
    const timedOut=await Promise.race([ended.then(()=>false),wait(10_000,true,{ref:false})]);
    if(timedOut){child.kill('SIGKILL');await ended;}
  };
  try{
    const {ready}=await message(payload=>Boolean(payload.ready));
    if(!/^http:\/\/127\.0\.0\.1:\d{1,5}$/u.test(ready??''))throw new Error('RAG_ACCEPTANCE_INVALID_REPLICA');
    return {url:ready!,command,close,pid:child.pid};
  }catch(error){
    await close();
    throw error;
  }
}

export interface Reply<T>{status:number;data?:T;code?:string;}
export async function localRequest<T>(url:string,path:string,headers:Record<string,string>,payload?:unknown,method='POST'):Promise<Reply<T>>{
  const response=await fetch(url+path,{method,headers:{'content-type':'application/json',...headers},
    ...(payload===undefined?{}:{body:JSON.stringify(payload)}),signal:AbortSignal.timeout(11_000)});
  const body=await response.json() as {data?:T;error?:{code?:string}};
  return {status:response.status,data:body.data,code:body.error?.code};
}

type Sample={group:string;status:number;code?:string;expected:boolean;wrongScope?:boolean;falseEmpty?:boolean};
type MeasuredSample=Sample&{elapsed:number;dispatchLag:number;completedAt:number};
type Summary={count:number;good:number;wrongResult:number;falseEmpty:number;wrongScope:number;status:Record<string,number>;
  errors:Record<string,number>;p50:number|null;p95:number|null;p99:number|null;errorP99:number|null};
const summarize=(rows:MeasuredSample[]):Summary=>{
  const status:Record<string,number>={},errors:Record<string,number>={};
  for(const row of rows){
    bump(status,String(row.status));
    if(row.code)bump(errors,row.code);
  }
  const times=rows.filter(row=>row.status===200).map(row=>row.elapsed);
  return {count:rows.length,good:rows.filter(row=>row.status===200&&row.expected&&!row.wrongScope).length,
    wrongResult:rows.filter(row=>row.status===200&&!row.expected).length,falseEmpty:rows.filter(row=>row.falseEmpty).length,
    wrongScope:rows.filter(row=>row.wrongScope).length,status,errors,
    p50:percentile(times,0.5),p95:percentile(times,0.95),p99:percentile(times,0.99),
    errorP99:percentile(rows.filter(row=>row.status!==200).map(row=>row.elapsed),0.99)};
};

/** Offer requests against a monotonic schedule. Replies never drive the next arrival. */
export async function openLoad(rate:number,seconds:number,send:(index:number)=>Promise<Sample>){
  const start=performance.now(),pending:Promise<MeasuredSample>[]=[];
  for(let i=0,n=Math.round(rate*seconds);i<n;i++){
    const due=start+i*1000/rate,left=due-performance.now();
    if(left>0)await wait(Math.ceil(left));
    const dispatched=performance.now();
    pending.push(send(i).catch((error:unknown)=>({group:'transport',status:0,expected:false,
      code:error instanceof Error?error.name:'UNKNOWN'})).then(reply=>{
      const completedAt=performance.now();
      return {...reply,elapsed:completedAt-due,completedAt,dispatchLag:Math.max(0,dispatched-due)};
    }));
  }
  const lastDispatch=performance.now(),rows=await Promise.all(pending),ended=performance.now(),total=summarize(rows);
  const offeredMs=Math.max(seconds*1000,lastDispatch-start);
  const perGroup=Object.fromEntries([...new Set(rows.map(row=>row.group))].map(group=>[group,summarize(rows.filter(row=>row.group===group))]));
  return {...total,perGroup,offeredRate:Math.round(rows.length*1000/offeredMs*10)/10,
    goodput:Math.round(rows.filter(row=>row.completedAt<=start+offeredMs&&row.expected&&!row.wrongScope&&row.status===200).length*1000/offeredMs*10)/10,
    dispatchP99:percentile(rows.map(row=>row.dispatchLag),0.99),drainMs:Math.round(Math.max(0,ended-(start+offeredMs)))};
}
