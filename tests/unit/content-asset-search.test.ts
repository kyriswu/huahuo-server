import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type pg from 'pg';
import { expect, it, vi } from 'vitest';
import { ContentAssetService } from '../../src/modules/content-assets/service.js';
import { RagQueryService, type AssetSearchMatch } from '../../src/modules/rag/query-service.js';
import { SearchQueryTiming } from '../../src/modules/rag/query-timing.js';
import { config } from '../helpers.js';

const scope={userId:randomUUID(),sessionId:randomUUID(),traceId:randomUUID()};
const updatedAt=new Date('2026-01-01');
function fixture(matches?:AssetSearchMatch[],sessionValid=true){
 const sql=vi.fn(async (statement:string, values:unknown[]=[])=>{
  const result=(rows:unknown[])=>({rows,rowCount:rows.length});
  if(statement.includes('FROM user_sessions'))return result(sessionValid?[{id:scope.sessionId}]:[]);
  if(statement.includes('SELECT next_cursor FROM account_content_state')){
   expect(values).toEqual([scope.userId]);return result([{next_cursor:'42'}]);
  }
  if(['BEGIN','COMMIT','ROLLBACK'].includes(statement)||statement.includes("set_config('statement_timeout'"))return result([]);
  throw new Error('UNEXPECTED_SQL: '+statement);
 });
 const pool={connect:async()=>Object.assign(new EventEmitter(),{query:sql,release(){}})} as unknown as pg.Pool;
 const settings=config();
 const index=vi.fn(()=>{throw new Error('UNEXPECTED_INDEX');});
 const rag=new RagQueryService(pool,settings,{index});
 const searchAssets=vi.spyOn(rag,'searchAssets');
 if(matches)searchAssets.mockResolvedValue({results:matches,contentCursor:'42'});
 const service=new ContentAssetService(pool,'test',settings,rag);
 const search=(input:Partial<Parameters<ContentAssetService['search']>[1]>={})=>
  service.search(scope,{query:'查找正文',...input});
 return {search,searchAssets,index,sql};
}

it('maps verified asset matches in recall order with their display revision and score',async()=>{
 const a=randomUUID(),b=randomUUID();
 const f=fixture([{id:a,revisionId:'first',title:'甲',updatedAt,score:0,staleSource:true},{id:b,revisionId:'second',title:'乙',updatedAt,score:0.4,staleSource:false}]);
 const result=await f.search({mode:'hybrid'});
 expect(result.results).toEqual([
  {ownerRef:{kind:'content_asset',id:a},revisionId:'first',title:'甲',updatedAt:updatedAt.toISOString(),part:'raw',path:'content-assets/'+a+'.md',matchMode:'hybrid',score:0,staleSource:true},
  {ownerRef:{kind:'content_asset',id:b},revisionId:'second',title:'乙',updatedAt:updatedAt.toISOString(),part:'raw',path:'content-assets/'+b+'.md',matchMode:'hybrid',score:0.4,staleSource:false},
 ]);
 expect(result.contentCursor).toBe('42');
 expect(f.sql).not.toHaveBeenCalled();
});

it('passes the parsed selection to the shared budget and defaults to keyword asset search',async()=>{
 const f=fixture([]),folderIds=[randomUUID()];
 await f.search({folderIds,limit:2});
 expect(f.searchAssets).toHaveBeenCalledExactlyOnceWith(scope,
  {query:'查找正文',mode:'keyword',topK:2,filters:{query:'查找正文',folderIds,limit:2}},expect.any(SearchQueryTiming),undefined);
});

it.each([{contentAssetParts:['outline']},{ownerKinds:['unsupported']}])('only authorizes and reads the cursor for an incompatible selection (%j)',async input=>{
 const f=fixture();
 const result=await f.search(input);
 expect(result).toMatchObject({contentCursor:'42',results:[]});
 expect(f.index).not.toHaveBeenCalled();
 expect(f.sql.mock.calls.filter(([sql])=>sql==='BEGIN')).toHaveLength(1);
});

it('rejects an expired session before consulting the index',async()=>{
 const f=fixture(undefined,false);
 await expect(f.search()).rejects.toMatchObject({code:'AUTH_SESSION_EXPIRED'});
 expect(f.index).not.toHaveBeenCalled();
});
