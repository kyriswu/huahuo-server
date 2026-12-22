import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig } from '../../../../dist/config/config.js';
import { poolFor } from '../../../../dist/plugins/dependencies.js';
import { knowledgeIndex, snapshotForSource } from '../../../../dist/modules/kb/profile.js';
import { sameIndexTarget } from '../../../../dist/modules/kb/repository.js';
import { tablesForSource } from '../../../../dist/modules/kb/types.js';
import { transaction } from '../../../../dist/modules/identity/store.js';
import { createMilvusClient } from '../../../../dist/integrations/search-index/milvus.js';

// One-time test maintenance for the chunking cutover. Raw PG, OSS and
// Manticore file bodies are not derived vector metadata and are never changed.
const args=process.argv.slice(2);
if(args.length>1||args.length===1&&args[0]!=='--apply')throw new Error('KB_RETIRE_OPTIONS_INVALID');
const apply=args[0]==='--apply',config=loadConfig('api-server');
if(config.appEnv!=='test')throw new Error('KB_RETIRE_TEST_ONLY');
const pool=poolFor(config);
const pageSize=128,pointPageSize=2048;
const signal=AbortSignal.timeout(15*60_000);
const report=value=>console.log(JSON.stringify(value));
async function milvusRequest(operation,request) {
  // Milvus can reject a batch while the deployment's byte-rate quota recovers.
  // Both deleting the same point IDs and checking their absence are idempotent.
  for(let attempt=0;attempt<=5;attempt++){
    signal.throwIfAborted();
    const response=await request(),status=response.status??response;
    if(['Success','0'].includes(String(status.error_code??'Success'))&&Number(status.code??0)===0)return response;
    if(String(status.error_code)!=='RateLimit'||attempt===5){
      throw new Error(`KB_RETIRE_MILVUS_FAILED ${operation} ${String(status.error_code??status.code)}`);
    }
    await delay(Math.min(500*2**attempt,4000),undefined,{signal});
  }
}
try{
  for(const sourceType of ['content_asset','file']){
    const snapshot=snapshotForSource(config,sourceType,'markdown');
    const {builds,chunks}=tablesForSource(sourceType);
    const values=[snapshot.target.connectionId,snapshot.target.database,snapshot.target.collection,snapshot.rules.version];
    const old=`${sameIndexTarget('b')} AND b.snapshot #>> '{rules,version}' IS DISTINCT FROM $4::text`;
    const pending=`${old} AND (b.published OR b.cleanup_status<>'ready')`;
    const {rows:[before]}=await pool.query(`SELECT count(*)::int AS builds,coalesce(sum(b.chunk_count),0)::bigint AS recorded_points,
      count(*) FILTER(WHERE b.published)::int AS published,
      count(*) FILTER(WHERE task.state NOT IN ('succeeded','failed','cancelled'))::int AS running
      FROM ${builds} b LEFT JOIN tasks task ON task.id=b.task_id WHERE ${pending}`,values);
    report({sourceType,mode:apply?'apply':'inventory',...before});
    if(!apply||before.builds===0)continue;
    if(before.running)throw new Error('KB_RETIRE_ACTIVE_TASKS');
    const index=knowledgeIndex(config,snapshot,undefined,pool);
    const client=createMilvusClient(config.milvus),primary=sourceType==='content_asset'?'chunk_id':'id';
    let retired=0,retiredPointIds=0,after=null;
    try{
      await index.ensureReady();
      await client.connectPromise;
      while(true){
        signal.throwIfAborted();
        const ids=await transaction(pool,async tx=>{
          const page=(await tx.query(`SELECT b.id
            FROM ${builds} b WHERE ${pending} AND ($5::uuid IS NULL OR b.id>$5)
            ORDER BY b.id LIMIT $6 FOR UPDATE OF b`,[...values,after,pageSize])).rows.map(row=>row.id);
          if(!page.length)return page;
          const running=await tx.query(`SELECT 1 FROM ${builds} b JOIN tasks t ON t.id=b.task_id
            WHERE b.id=ANY($1::uuid[]) AND t.state NOT IN ('succeeded','failed','cancelled') LIMIT 1`,[page]);
          if(running.rowCount)throw new Error('KB_RETIRE_ACTIVE_TASKS');
          await tx.query(`UPDATE ${builds} b SET published=false,
            status=CASE WHEN b.status='deleted' THEN b.status ELSE 'superseded' END,
            cleanup_status='pending',updated_at=now() WHERE b.id=ANY($1::uuid[])`,[page]);
          return page;
        });
        if(!ids.length)break;
        let cursor='';
        while(true){
          signal.throwIfAborted();
          const points=(await pool.query(`SELECT DISTINCT c.point_id FROM ${chunks} c
            WHERE c.build_id=ANY($1::uuid[]) AND c.point_id>$2
            AND NOT EXISTS (SELECT 1 FROM ${chunks} live JOIN ${builds} b ON b.id=live.build_id
              WHERE live.point_id=c.point_id AND ${sameIndexTarget('b',4)}
               AND b.snapshot #>> '{rules,version}'=$7)
            ORDER BY c.point_id LIMIT $3`,[ids,cursor,pointPageSize,...values])).rows.map(row=>row.point_id);
          if(!points.length)break;
          if(points.some(id=>typeof id!=='string'||!id||Buffer.byteLength(id)>256))throw new Error('KB_RETIRE_POINT_ID_INVALID');
          // Use the stored old profile point IDs (which cannot be regenerated by
          // the current profile) and verify logical absence with Strong reads.
          // Large bounded batches avoid thousands of small deletes of test-only
          // load-test data. No collection or source-wide deletion is used.
          const expr=`${primary} in [${points.map(id=>JSON.stringify(id)).join(',')}]`;
          await milvusRequest('delete',()=>client.deleteEntities({collection_name:snapshot.target.collection,expr}));
          const absent=await milvusRequest('verify',()=>client.query({collection_name:snapshot.target.collection,filter:expr,
            output_fields:[primary],limit:1,consistency_level:'Strong'}));
          if(absent.data.length)throw new Error('KB_RETIRE_POINT_REMAINS');
          retiredPointIds+=points.length;
          cursor=points.at(-1);
        }
        await pool.query(`UPDATE ${builds} SET cleanup_status='ready',updated_at=now()
          WHERE id=ANY($1::uuid[]) AND NOT published`,[ids]);
        retired+=ids.length;
        after=ids.at(-1);
        if(retired>=pageSize&&retired%512===0)report({sourceType,retired,retiredPointIds});
      }
      const {rows:[remaining]}=await pool.query(`SELECT count(*)::int AS count FROM ${builds} b WHERE ${pending}`,values);
      if(remaining.count)throw new Error('KB_RETIRE_REMAINING_BUILDS');
      report({sourceType,retired,retiredPointIds,remaining:remaining.count});
    }finally{await Promise.allSettled([index.close(),client.closeConnection()]);}
  }
}finally{await pool.end();}
