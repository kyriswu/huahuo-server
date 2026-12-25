import { parseArgs } from 'node:util';
import { loadConfig } from '../../../../dist/config/config.js';
import { poolFor } from '../../../../dist/plugins/dependencies.js';
import { snapshotForSource } from '../../../../dist/modules/kb/profile.js';
import { createMilvusClient } from '../../../../dist/integrations/search-index/milvus.js';
import { graphVectorIndex } from '../../../../dist/modules/asset-graph/vector-index.js';

const oldCollection='huahuo_kb_keyword_chunks';
const {values:args}=parseArgs({options:{apply:{type:'boolean'},'expected-id':{type:'string'},'connection-id':{type:'string'}}});
const config=loadConfig('worker');
const target=snapshotForSource(config,'content_asset','markdown').target;
if(config.appEnv!=='test'||config.milvus.database!=='default'||target.collection===oldCollection||
   !config.manticore||Object.hasOwn(config.kb,'documentCollection')) throw Error('KEYWORD_RETIRE_TEST_TARGET_REQUIRED');
if(args.apply&&(!/^\d+$/u.test(args['expected-id']??'')||args['connection-id']!==target.connectionId))
  throw Error('KEYWORD_RETIRE_EXPECTED_TARGET_REQUIRED');

const pool=poolFor(config),client=createMilvusClient(config.milvus);
const checked=(result,operation)=>{
  const status=result.status??result;
  if(!['Success','0'].includes(String(status.error_code??'Success'))||Number(status.code??0)!==0)
    throw Error('KEYWORD_RETIRE_MILVUS_'+operation+' '+String(status.error_code??status.code));
  return result;
};
const request=collection_name=>({collection_name,db_name:target.database});
const describe=async name=>checked(await client.describeCollection(request(name)),'DESCRIBE');
const list=async()=>checked(await client.showCollections({db_name:target.database}),'LIST').data.map(item=>item.name).sort();
const retained=[target.collection,'speaker_voiceprint'].sort();
const originalIds=new Map();
const binding=[target.connectionId,target.database,oldCollection];
const sameTarget="snapshot #>> '{target,connectionId}'=$1 AND snapshot #>> '{target,database}'=$2 AND snapshot #>> '{target,collection}'=$3";
const activeSql=`SELECT kind,count(*)::int AS count FROM tasks
  WHERE kind IN ('rag.document-ingest','rag.toc-refresh','rag.document-cleanup','text.ingest','chat.prepare-attachment')
  AND state NOT IN ('succeeded','failed','cancelled') GROUP BY kind`;
const ensureDrained=async()=>{
  if((await pool.query(activeSql)).rowCount)throw Error('KEYWORD_RETIRE_ACTIVE_TASKS');
  if((await pool.query("SELECT 1 FROM kb_content_asset_hybrid_builds WHERE snapshot #>> '{target,collection}'=$1 LIMIT 1",[oldCollection])).rowCount)
    throw Error('KEYWORD_RETIRE_ASSET_REFERENCE');
};
try{
  await client.connectPromise;
  await ensureDrained();
  const before=await list();
  if(before.some(name=>name!==oldCollection&&!retained.includes(name))||retained.some(name=>!before.includes(name)))
    throw Error('KEYWORD_RETIRE_COLLECTION_SET_CHANGED');
  for(const name of retained)originalIds.set(name,String((await describe(name)).collectionID));
  const exists=before.includes(oldCollection);
  const old=exists?await describe(oldCollection):undefined;
  if(old&&(old.aliases?.length??0)!==0)throw Error('KEYWORD_RETIRE_ALIASES_PRESENT');
  const {rows:[metadata]}=await pool.query(`SELECT count(*)::int AS builds,
    count(*) FILTER(WHERE published)::int AS published,
    count(*) FILTER(WHERE cleanup_status<>'ready')::int AS pending
    FROM kb_document_keyword_builds WHERE ${sameTarget}`,binding);
  const {rows:[graph]}=await pool.query(`SELECT user_id,asset_id,source_version,index_generation,jsonb_array_length(semantics)::int AS count
    FROM asset_graph_sources WHERE retire_at IS NULL AND indexed AND jsonb_array_length(semantics)>0
    ORDER BY index_generation DESC LIMIT 1`);
  if(!graph)throw Error('KEYWORD_RETIRE_GRAPH_SAMPLE_REQUIRED');
  const verifiedGraph=await graphVectorIndex(config).read({userId:graph.user_id,assetId:graph.asset_id,version:graph.source_version,
    generation:String(graph.index_generation)},graph.count,AbortSignal.timeout(15_000));
  if(verifiedGraph.vectors.length!==graph.count)throw Error('KEYWORD_RETIRE_GRAPH_UNAVAILABLE');
  console.log(JSON.stringify({environment:config.appEnv,target,collection:oldCollection,id:old&&String(old.collectionID),
    retained:Object.fromEntries(originalIds),metadata,graphManticoreVerified:true,apply:args.apply===true}));
  if(!args.apply)process.exitCode=0;
  else{
    if(exists){
      if(String(old.collectionID)!==args['expected-id'])throw Error('KEYWORD_RETIRE_ID_MISMATCH');
      await ensureDrained();
      if(String((await describe(oldCollection)).collectionID)!==args['expected-id'])throw Error('KEYWORD_RETIRE_ID_MISMATCH');
      await pool.query(`UPDATE kb_document_keyword_builds SET published=false,
        status=CASE WHEN status='deleted' THEN status ELSE 'superseded' END,cleanup_status='pending',updated_at=now()
        WHERE ${sameTarget} AND published`,binding);
      checked(await client.dropCollection(request(oldCollection)),'DROP');
    }
    if(checked(await client.hasCollection(request(oldCollection)),'VERIFY').value!==false)
      throw Error('KEYWORD_RETIRE_COLLECTION_REMAINS');
    await pool.query(`UPDATE kb_document_keyword_builds SET published=false,
      status=CASE WHEN status='deleted' THEN status ELSE 'superseded' END,cleanup_status='ready',updated_at=now()
      WHERE ${sameTarget} AND (published OR cleanup_status<>'ready')`,binding);
    await ensureDrained();
    const after=await list();
    if(JSON.stringify(after)!==JSON.stringify(retained))throw Error('KEYWORD_RETIRE_COLLECTION_SET_CHANGED');
    for(const name of retained){
      if(String((await describe(name)).collectionID)!==originalIds.get(name))throw Error('KEYWORD_RETIRE_RETAINED_ID_CHANGED');
    }
    const {rows:[remaining]}=await pool.query(`SELECT count(*)::int AS count FROM kb_document_keyword_builds
      WHERE ${sameTarget} AND (published OR cleanup_status<>'ready')`,binding);
    if(remaining.count!==0)throw Error('KEYWORD_RETIRE_METADATA_REMAINS');
    console.log(JSON.stringify({status:exists?'retired':'already_absent',collection:oldCollection,
      retained:Object.fromEntries(originalIds),remainingCurrentTargetPublications:remaining.count}));
  }
}finally{await Promise.allSettled([client.closeConnection(),pool.end()]);}
