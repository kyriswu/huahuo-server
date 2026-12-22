import { loadConfig } from '../../../../dist/config/config.js';
import { poolFor } from '../../../../dist/plugins/dependencies.js';
import { knowledgeIndex, snapshotForSource } from '../../../../dist/modules/kb/profile.js';
import { sameIndexTarget } from '../../../../dist/modules/kb/repository.js';
import { tablesForSource } from '../../../../dist/modules/kb/types.js';
import { transaction } from '../../../../dist/modules/identity/store.js';

// One-time test maintenance for the chunking cutover. Raw PG, OSS and
// Manticore file bodies are not derived vector metadata and are never changed.
const args=process.argv.slice(2);
if(args.length>1||args.length===1&&args[0]!=='--apply')throw new Error('KB_RETIRE_OPTIONS_INVALID');
const apply=args[0]==='--apply',config=loadConfig('api-server');
if(config.appEnv!=='test')throw new Error('KB_RETIRE_TEST_ONLY');
const pool=poolFor(config);
const pageSize=64,pointPageSize=512;
const signal=AbortSignal.timeout(15*60_000);
const report=value=>console.log(JSON.stringify(value));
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
    let retired=0,deletedPoints=0,after=null;
    try{
      await index.ensureReady();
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
          await index.deletePoints(points,{signal});
          deletedPoints+=points.length;
          cursor=points.at(-1);
        }
        await pool.query(`UPDATE ${builds} SET cleanup_status='ready',updated_at=now()
          WHERE id=ANY($1::uuid[]) AND NOT published`,[ids]);
        retired+=ids.length;
        after=ids.at(-1);
        if(retired>=pageSize&&retired%512===0)report({sourceType,retired,deletedPoints});
      }
      const {rows:[remaining]}=await pool.query(`SELECT count(*)::int AS count FROM ${builds} b WHERE ${pending}`,values);
      if(remaining.count)throw new Error('KB_RETIRE_REMAINING_BUILDS');
      report({sourceType,retired,deletedPoints,remaining:remaining.count});
    }finally{await index.close();}
  }
}finally{await pool.end();}
