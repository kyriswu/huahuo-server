import {randomUUID} from 'node:crypto';
import {setTimeout as wait} from 'node:timers/promises';
import {parseArgs} from 'node:util';
import {loadConfig} from '../dist/config/config.js';
import {createMilvusInspection} from '../dist/integrations/search-index/milvus-inspection.js';
import {auditKbPage,auditMaxPageSize} from '../dist/modules/kb/consistency.js';
import {repairKbSource} from '../dist/modules/kb/consistency-repair.js';
import {snapshotForSource} from '../dist/modules/kb/profile.js';
import {kbSourceProgress,kbTaskBacklog} from '../dist/modules/kb/source-status.js';
import {poolFor} from '../dist/plugins/dependencies.js';

const runId=randomUUID(),controller=new globalThis.AbortController();
const stop=()=>controller.abort(new Error('KB_AUDIT_CANCELLED'));
const report=(event,data)=>console.log(JSON.stringify({event,entryPoint:'cli',runId,...data}));
const invalid=()=>{throw new Error('KB_AUDIT_OPTIONS_INVALID');};
const uuid=value=>typeof value==='string'&&/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/iu.test(value);
const bounded=(value,fallback,max)=>{
  if(value===undefined)return fallback;
  if(!/^[1-9]\d*$/.test(value)||Number(value)>max)invalid();
  return Number(value);
};
function resume(token,target){
  if(!token)return undefined;
  let state;
  try{state=JSON.parse(Buffer.from(token,'base64url').toString('utf8'));}catch{invalid();}
  const cursor=state?.cursor;
  if(state?.target!==JSON.stringify(target)||!cursor||(!cursor.postgres&&!cursor.milvus))invalid();
  if(cursor.postgres!==null&&(!uuid(cursor.postgres?.buildId)||!Number.isSafeInteger(cursor.postgres?.ordinal)||cursor.postgres.ordinal<0))invalid();
  if(cursor.milvus!==null&&(typeof cursor.milvus!=='string'||!cursor.milvus||Buffer.byteLength(cursor.milvus)>256))invalid();
  return cursor;
}
const makeToken=(cursor,target)=>cursor?Buffer.from(JSON.stringify({target:JSON.stringify(target),cursor})).toString('base64url'):null;

let pool;
process.once('SIGINT',stop);process.once('SIGTERM',stop);
try{
  const {values:v}=parseArgs({options:{
    'asset-only':{type:'boolean'},'documents-only':{type:'boolean'},'page-size':{type:'string'},pages:{type:'string'},resume:{type:'string'},
    'source-type':{type:'string'},'source-id':{type:'string'},'user-id':{type:'string'},'workspace-id':{type:'string'},
    'verify-body':{type:'boolean'},'build-id':{type:'string'},revision:{type:'string'},apply:{type:'boolean'},backlog:{type:'boolean'},
  }});
  const sourceType=v['source-type'],id=v['source-id'],userId=v['user-id'],workspaceId=v['workspace-id'],buildId=v['build-id'];
  const scoped=sourceType!==undefined||id!==undefined||userId!==undefined||workspaceId!==undefined;
  if(v['asset-only']&&v['documents-only']||v.resume&&!v['asset-only']&&!v['documents-only'])invalid();
  if(v.backlog&&Object.keys(v).length!==1)invalid();
  if(scoped){
    if(!['content_asset','file','text'].includes(sourceType)||!uuid(id)||!uuid(userId)
      ||(sourceType==='content_asset'?workspaceId!==undefined:!uuid(workspaceId))
      ||v['asset-only']||v['documents-only']||v.resume||v.pages||v['page-size'])invalid();
  }else if(buildId||v.revision||v.apply||v['verify-body'])invalid();
  if((buildId!==undefined)!==(v.revision!==undefined)||((buildId||v.apply)&&(!uuid(buildId)||!v.revision||v.revision.length>128||v['verify-body'])))invalid();
  const pageSize=bounded(v['page-size'],auditMaxPageSize,auditMaxPageSize),pages=bounded(v.pages,5,40);
  const config=loadConfig(v.apply?'worker':'api-server');
  const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(90_000)]);
  pool=poolFor(config);
  if(v.backlog){
    report('rag.audit.backlog',{workflows:await kbTaskBacklog(pool)});
  }else if(scoped&&!buildId){
    report('rag.audit.source',await kbSourceProgress(pool,config,{type:sourceType,id,userId,workspaceId},{verifyBody:v['verify-body'],signal}));
  }else{
    const kinds=scoped?[sourceType]:v['asset-only']?['content_asset']:v['documents-only']?['file']:['content_asset','file'];
    for(const kind of kinds){
      signal.throwIfAborted();
      const snapshot=snapshotForSource(config,kind,'markdown');
      const target={sourceType:kind,binding:snapshot.target,layout:snapshot.indexLayout??'bm25'};
      const inspect=createMilvusInspection(config.milvus,snapshot);
      try{
        if(scoped){
          const result=await repairKbSource(pool,config,{type:sourceType,id,userId,workspaceId},{buildId,revision:v.revision},{inspect,apply:v.apply,signal});
          report(v.apply?'rag.repair.finished':'rag.repair.review',{...target,...result});
        }else{
          let cursor=resume(v.resume,target);
          for(let i=0;i<pages;i++){
            const {next,...page}=await auditKbPage(pool,kind,snapshot,inspect,cursor,pageSize,signal);
            const counts={};
            for(const item of page.findings)counts[item.reason]=(counts[item.reason]??0)+1;
            report('rag.audit.page',{...target,...page,counts,resume:makeToken(next,target)});
            if(!next)break;
            cursor=next;
            if(i+1<pages)await wait(100,undefined,{signal});
          }
        }
      }finally{await inspect.close();}
    }
  }
}catch(error){
  const signature=error?.code??error?.message;
  const code=/^(?:KB|MILVUS)_[A-Z0-9_]+$/.test(signature??'')?signature
    :controller.signal.aborted?'KB_AUDIT_CANCELLED':'KB_AUDIT_FAILED';
  report('rag.audit.failed',{code});
  process.exitCode=1;
}finally{
  process.off('SIGINT',stop);process.off('SIGTERM',stop);
  await pool?.end();
}
