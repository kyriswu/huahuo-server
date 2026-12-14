import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type pg from 'pg';
import { expect, it, vi } from 'vitest';
import { ContentAssetService } from '../../src/modules/content-assets/service.js';
import { RagQueryService, type RagQueryInput } from '../../src/modules/rag/query-service.js';
import { assertScope, transaction, type Scope } from '../../src/modules/identity/store.js';
import { config } from '../helpers.js';

const [a,b,c]=[randomUUID(),randomUUID(),randomUUID()] as const;
const scope={userId:randomUUID(),sessionId:randomUUID(),traceId:randomUUID()};
function fixture(hits:Record<string,unknown>[], assetIds:string[], sessionValid=true){
 const sql=vi.fn(async (statement:string, values:unknown[]=[])=>{
  let rows:unknown[]=[];
  if(statement.includes('FROM user_sessions'))rows=sessionValid?[{id:scope.sessionId}]:[];
  else if(statement.includes('SELECT asset.content_asset_id,asset.title')){
   expect(statement).toContain("asset.user_id=$2 AND asset.state='active'");
   expect(values[1]).toBe(scope.userId);
   rows=assetIds.filter(id=>(values[0] as string[]).includes(id)).map(id=>({
    content_asset_id:id,title:id,updated_at:new Date('2026-01-01'),
   }));
  }else if(statement.includes('SELECT next_cursor FROM account_content_state')){
   expect(values).toEqual([scope.userId]);
   rows=[{next_cursor:'42'}];
  }else if(!['BEGIN','COMMIT','ROLLBACK'].includes(statement)&&!statement.includes("set_config('statement_timeout'"))throw new Error('UNEXPECTED_SQL: '+statement);
  return {rows,rowCount:rows.length};
 });
 const pool={query:sql,connect:async()=>Object.assign(new EventEmitter(),{query:sql,release(){}})} as unknown as pg.Pool;
 const settings=config(), rag=new RagQueryService(pool,settings);
 const recalled={query:'查找正文',mode:'hybrid' as const,results:hits};
 const recall=vi.fn<(scope:Scope,input:RagQueryInput)=>Promise<typeof recalled>>(async()=>recalled);
 const withRequest=rag.withRequest.bind(rag);
 vi.spyOn(rag,'withRequest').mockImplementation((s,timing,signal,run)=>withRequest(s,timing,signal,request=>run({
  ...request,query:async input=>{await transaction(pool,tx=>assertScope(tx,s),request.budget);return recall(s,input);},
 })));
 const service=new ContentAssetService(pool,'test',settings,rag);
 const search=(input:Partial<Parameters<ContentAssetService['search']>[1]>={})=>
  service.search(scope,{query:'查找正文',...input});
 const titleQueries=()=>sql.mock.calls.filter(([statement])=>statement.includes('SELECT asset.content_asset_id,asset.title'));
 return {search,recall,sql,titleQueries};
}

it('returns the first hit for each asset in RAG order, using one title lookup',async()=>{
 const f=fixture([
  {documentKey:a,revisionId:'first',rerankScore:0,rrfScore:0.6},
  {documentKey:a,revisionId:'duplicate',rerankScore:0.1},
  {documentKey:b,revisionId:'second',rrfScore:0.4},
 ],[b,a]);
 const result=await f.search({mode:'hybrid'});
 expect(result.results.map(hit=>[hit.ownerRef.id,hit.revisionId,hit.score])).toEqual([[a,'first',0],[b,'second',0.4]]);
 expect(f.titleQueries()).toHaveLength(1);
 expect(f.titleQueries()[0]?.[1]).toEqual([[a,b],scope.userId]);
});

it('leaves missing assets out and keeps keyword mode and the account cursor',async()=>{
 const f=fixture([
  {documentKey:a,revisionId:'a',keywordScore:3},
  {documentKey:b,revisionId:'missing',keywordScore:2},
  {documentKey:c,revisionId:'c',keywordScore:0},
 ],[c,a]);
 const result=await f.search();
 expect(f.recall).toHaveBeenCalledWith(scope,expect.objectContaining({mode:'keyword',sourceType:'content_asset'}));
 expect(result.results.map(hit=>[hit.ownerRef.id,hit.score])).toEqual([[a,3],[c,0]]);
 expect(result.contentCursor).toBe('42');
});

it.each([{}, {contentAssetParts:['outline']}])('skips title lookup with no eligible hit (%j)',async input=>{
 const f=fixture([],[]);
 const result=await f.search(input);
 expect(result).toMatchObject({contentCursor:'42',results:[]});
 expect(f.titleQueries()).toHaveLength(0);
 expect(f.sql.mock.calls.filter(([sql])=>sql==='BEGIN')).toHaveLength('contentAssetParts' in input?1:2);
});

it('rejects an expired session before recall or the title lookup',async()=>{
 const f=fixture([{documentKey:a}],[a],false);
 await expect(f.search()).rejects.toMatchObject({code:'AUTH_SESSION_EXPIRED'});
 expect(f.recall).not.toHaveBeenCalled();
 expect(f.titleQueries()).toHaveLength(0);
});
