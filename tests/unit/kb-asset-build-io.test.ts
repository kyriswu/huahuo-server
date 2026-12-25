import { EventEmitter } from 'node:events';
import type pg from 'pg';
import { expect, it, vi } from 'vitest';
import { digest } from '../../src/lib/crypto.js';
import { KnowledgeIndexJobs } from '../../src/modules/kb/jobs.js';
import { identifyChunks } from '../../src/modules/kb/plan.js';
import { kbTokenizer, snapshotForSource } from '../../src/modules/kb/profile.js';
import { sourceState } from '../../src/modules/kb/repository.js';
import { splitKnowledgeContent } from '../../src/modules/kb/split.js';
import type { KbBuild } from '../../src/modules/kb/types.js';
import type { Attempt } from '../../src/modules/tasks/execution.js';
import { config } from '../helpers.js';

vi.mock('pg', async importOriginal => {
 const actual = await importOriginal<typeof import('pg')>();
 return {...actual, default: {...actual.default, Client: class extends EventEmitter {
  constructor(private readonly options:{sessionQuery:(sql:string,values:unknown[])=>Promise<unknown>}){super();}
  async connect(){}
  async query(sql:string,values:unknown[]=[]){
   if(sql.startsWith('SELECT pg_advisory_lock')||sql==='SELECT 1')return {rows:[]};
   return this.options.sessionQuery(sql,values);
  }
  async end(){}
 }}};
});

const asset = {source_type:'content_asset', source_id:'asset', user_id:'user'} as const;
const revision = 'current-raw';
const assetRow = {
 state:'active', processing_status:'ready', asset_kind:'creative',
 created_at:new Date('2026-01-01'), updated_at:new Date('2026-01-02'),
 revision,
};

function projectSource(sql: string, values: unknown[], content: string | null) {
 expect(sql).toContain("p.part='raw'");
 expect(sql).toContain("u.status='active'");
 expect(values.slice(0,2)).toEqual([asset.source_id,asset.user_id]);
 if (sql.includes('AS has_content')) {
  expect(sql).toContain('coalesce(octet_length(btrim(p.content_markdown, $3)) > 0, false)');
  const trimChars = String(values[2]);
  return {...assetRow, has_content:content!==null && [...content].some(char=>!trimChars.includes(char))};
 }
 expect(sql).toContain('p.content_markdown AS content');
 expect(values).toHaveLength(2);
 return {...assetRow, content};
}

it.each([null, '', ' \r\n\t', '\u3000\u00a0\u2028\ufeff', '\u0085', '正文 \u3000'])(
 'preserves full-read eligibility in the asset status projection (%j)',
 async content=>{
  const query=vi.fn(async (sql:string, values:unknown[])=>({rows:[projectSource(sql,values,content)]}));
  const tx={query} as unknown as pg.PoolClient;
  const {content:original,...state}=await sourceState(tx,asset);
  expect(original).toBe(content??'');
  expect(state.deleted).toBe(!content?.trim());
  expect(await sourceState(tx,asset,true,'status')).toEqual(state);
  expect(query.mock.calls[0]?.[0]).not.toContain('FOR UPDATE');
  expect(query.mock.calls[1]?.[0]).toContain('FOR UPDATE OF asset');
 },
);

async function fixture(options: {content?:string; revisionChanged?:boolean; leaseLost?:boolean; legacy?:boolean}={}) {
 const cfg=config();
 const body=options.content??'# A\n第一节\n\n# B\n第二节\n\n# C\n第三节\n\n# D\n已修改的第四节';
 const snapshot=snapshotForSource(cfg,'content_asset','markdown');
 if(options.legacy)snapshot.rules.maxChars=500;
 const tokenizer=await kbTokenizer(snapshot);
 const chunks=(await splitKnowledgeContent(body,'hybrid',{tokenizer,rules:snapshot.rules})).chunks;
 const last=chunks.at(-1);
 const build:KbBuild={
  ...asset, id:'build', source_revision:revision, task_id:'task', snapshot, config_hash:snapshot.configHash,
  content_hash:digest(body), status:'indexing', published:false, cleanup_status:'pending',
  chunk_count:chunks.length, planned:true, toc_status:'ready', toc:[],
 };
 const attempt={task:{id:build.task_id,user_id:asset.user_id,workspace_id:null},owner:'worker',version:1,attempt:1} as Attempt;
 const stored=identifyChunks(build,chunks).map(({draft,pointId})=>({ordinal:draft.ordinal,point_id:pointId,
  source_start:draft.start,source_end:draft.end,content_hash:draft.contentHash,input_hash:draft.inputHash,
  index_status:draft===last?'pending':'ready'}));
 const query=vi.fn(async (sql:string, values:unknown[]=[])=>{
  let rows:unknown[]=[];
  if (sql.includes('FROM content_assets asset')) {
   const row=projectSource(sql,values,body);
   rows=[options.revisionChanged&&sql.includes('AS has_content') ? {...row,revision:'newer-raw'} : row];
  } else if (sql.includes('FROM kb_content_asset_hybrid_builds WHERE id=$1') && sql.includes('AND task_id=$4')) rows=[build];
  else if (sql.startsWith('WITH locked AS MATERIALIZED')) rows=options.leaseLost ? [] : [attempt.task];
  else if (sql.startsWith('SELECT task_id FROM')) rows=[{task_id:build.task_id}];
  else if (sql.startsWith('SELECT ordinal,point_id,source_start,source_end,content_hash,index_status')) rows=stored;
  else if (sql.includes('SELECT b.planned,b.chunk_count')) rows=[{planned:true,chunk_count:build.chunk_count,total:stored.length,
   ready:stored.filter(row=>row.index_status==='ready').length,first:stored[0]?.ordinal??null,last:stored.at(-1)?.ordinal??null}];
  else if (sql.startsWith('UPDATE kb_')&&sql.includes("SET index_status='ready'")){
   const updated=stored.filter(row=>(values[1] as string[]).includes(row.point_id));
   for(const row of updated)row.index_status='ready';
   return {rows:[],rowCount:updated.length};
  }
  else if (sql.startsWith('UPDATE kb_') || sql.startsWith('SELECT 1 FROM kb_') ||
    sql.includes('ORDER BY id LIMIT 32') || ['BEGIN','COMMIT','ROLLBACK'].includes(sql)) {
   // Only the changed chunk was pending. No old point needs physical cleanup.
  } else throw new Error('UNEXPECTED_SQL: '+sql);
  return {rows,rowCount:rows.length};
 });
 const pool={options:{sessionQuery:query},query,connect:async()=>Object.assign(new EventEmitter(),{query,release(){}})} as unknown as pg.Pool;
 const embed=vi.fn(async (inputs:string[])=>inputs.map(()=>[1,0]));
 const jobs=new KnowledgeIndexJobs(pool,cfg,{
  index:()=>({kind:'hybrid',ensureReady:async()=>{},upsert:async()=>{},deletePoints:async()=>{},close:async()=>{},
   search:async()=>[],hybridSearch:async()=>[],searchKeyword:async()=>[]}),
  embedding:()=>({model:tokenizer.model,dimensions:2,embed}),
 });
 return {run:()=>jobs.executeBuild(build.id,attempt,'content_asset'),chunks,query,embed};
}

it('resumes a persisted plan with a smaller limit using the same current splitter',async()=>{
 const {run,chunks,embed}=await fixture({content:'甲'.repeat(700),legacy:true});
 expect(chunks.map(chunk=>chunk.charCount)).toEqual([500,250]);
 await run();
 expect(embed.mock.calls.flatMap(([inputs])=>inputs)).toEqual([chunks[1]?.embeddingText]);
});

it('fetches one full body during a resumed build and skips no-op updates of historical status',async()=>{
 const {run,chunks,query,embed}=await fixture();
 expect(chunks).toHaveLength(4);
 await run();
 const sql=query.mock.calls.map(([statement])=>statement);
 expect(sql.filter(s=>s.includes('p.content_markdown AS content'))).toHaveLength(1);
 expect(sql.filter(s=>s.includes('AS has_content'))).toHaveLength(5);
 expect(embed.mock.calls.flatMap(([inputs])=>inputs)).toEqual([chunks[3]?.embeddingText]);
 expect(sql.some(s=>s.includes("SET published=true,status='ready'"))).toBe(true);
 const retirement=sql.find(s=>s.includes('SET published=false,status=$4'));
 expect(retirement).toContain('AND (published OR status IS DISTINCT FROM $4)');
 expect(retirement).toContain('AND $7::uuid IS NULL');
});

it.each([
 [{content:'\r\n \u3000'},'KB_SOURCE_SUPERSEDED'],
 [{revisionChanged:true},'KB_SOURCE_SUPERSEDED'],
 [{leaseLost:true},'KB_LEASE_LOST'],
] as const)('declines publication when the build is no longer eligible (%j)',async(options,code)=>{
 const {run,query,embed}=await fixture(options);
 await expect(run()).rejects.toMatchObject({code});
 expect(query.mock.calls.some(([sql])=>sql.includes("SET published=true,status='ready'"))).toBe(false);
 expect(embed).not.toHaveBeenCalled();
});
