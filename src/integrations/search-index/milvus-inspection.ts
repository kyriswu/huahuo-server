import { ConsistencyLevelEnum } from '@zilliz/milvus2-sdk-node';
import type { MilvusConfig } from '../../config/config.js';
import { auditIndexFields, auditPrimary, type ExternalPoint, type PointInspection } from '../../modules/kb/consistency.js';
import type { KbSnapshot } from '../../modules/kb/types.js';
import type { WorkGate } from '../../lib/work-gate.js';
import { createMilvusClient, runMilvusOperation } from './milvus.js';

/** Reads the existing collection directly. Audit must never create or load a collection. */
export function createMilvusInspection(config: MilvusConfig,snapshot: KbSnapshot,gate?: WorkGate,signal?: AbortSignal):PointInspection & { close():Promise<void> }{
  let client:ReturnType<typeof createMilvusClient>|undefined;
  const key=auditPrimary(snapshot),fields=auditIndexFields(snapshot);
  const query=(filter:string,limit:number,outputFields=fields)=>{
    const execute=async()=>{
      const connection=client??=createMilvusClient({...config,database:snapshot.target.database});
      await connection.connectPromise;
      signal?.throwIfAborted();
      const result=await connection.query({collection_name:snapshot.target.collection,filter,limit,output_fields:outputFields,
        consistency_level:ConsistencyLevelEnum.Strong,timeout:5000});
      if(String(result.status?.error_code)!=='Success'||!Array.isArray(result.data)||result.data.length>limit)
        throw new Error('KB_AUDIT_MILVUS_READ_FAILED');
      return result.data as ExternalPoint[];
    };
    return gate ? runMilvusOperation(gate,execute,signal) : execute();
  };
  return {
    lookup:async ids=>ids.length?query(`${key} in [${[...new Set(ids)].map(id=>JSON.stringify(id)).join(',')}]`,ids.length):[],
    async page(after,limit){
      // Milvus Query returns its primary-key prefix. Check ordering before
      // advancing so an unsupported server cannot silently miss a page.
      const rows=await query(after===undefined?'':`${key} > ${JSON.stringify(after)}`,limit,[key]);
      let previous=after;
      for(const row of rows){
        const id=row[key];
        if(typeof id!=='string'||!id||(previous!==undefined&&Buffer.compare(Buffer.from(previous),Buffer.from(id))>=0))
          throw new Error('KB_AUDIT_MILVUS_CURSOR_ORDER');
        previous=id;
      }
      return rows;
    },
    close:async()=>{await client?.closeConnection();},
  };
}
