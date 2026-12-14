import { setTimeout as sleep } from 'node:timers/promises';
import type { IndexItemResult, IndexOptions } from '../rag-indexing/index.js';
import type { KeywordPoint, KeywordIndex } from './types.js';
import { MAX_INDEX_OPERATION_TIMEOUT_MS, runIndexOperation } from './operation.js';

/** Model-free, bounded keyword writes. Business persistence is the caller's responsibility. */
export async function indexKeywordChunks(
  records: readonly KeywordPoint[], index: Pick<KeywordIndex,'upsert'>,
  options: IndexOptions & { maxContentChars?:number; signal?:AbortSignal } = {},
): Promise<IndexItemResult[]> {
  const { batchSize=32, concurrency=2, timeoutMs=30_000, maxRetries=2, maxContentChars, signal } = options;
  signal?.throwIfAborted();
  if (!Number.isInteger(batchSize) || batchSize<1 || batchSize>512 || !Number.isInteger(concurrency) || concurrency<1 || concurrency>32
    || !Number.isInteger(timeoutMs) || timeoutMs<1 || timeoutMs>MAX_INDEX_OPERATION_TIMEOUT_MS || !Number.isInteger(maxRetries) || maxRetries<0 || maxRetries>5
    || (maxContentChars!==undefined && (!Number.isSafeInteger(maxContentChars) || maxContentChars<1))) {
    throw new Error('KB_KEYWORD_OPTIONS_INVALID');
  }
  if (new Set(records.map(record=>record.id)).size!==records.length) throw new Error('KB_KEYWORD_DUPLICATE_ID');
  if (records.some(record=>!record.id || !record.content.trim() || record.embedding!==undefined
    || (maxContentChars!==undefined && [...record.content].length>maxContentChars))) throw new Error('KB_KEYWORD_RECORD_INVALID');

  let cursor=0, timedOut=false;
  const results: IndexItemResult[] = [];
  const worker=async()=>{
    while (!timedOut && !signal?.aborted && cursor<records.length) {
      const start=cursor;
      cursor+=batchSize;
      const batch=records.slice(start,start+batchSize);
      let attempts=0;
      try {
        for (;;) {
          signal?.throwIfAborted();
          attempts++;
          const deadline=new Error('KB_KEYWORD_TIMEOUT');
          try {
            await runIndexOperation(cancel=>index.upsert(batch,{signal:cancel}),timeoutMs,deadline,signal);
            break;
          } catch (error) {
            if (error===deadline) timedOut=true;
            if (timedOut || signal?.aborted || attempts>maxRetries || (error as {retryable?:boolean})?.retryable===false) throw error;
            await sleep(Math.min(100*2**(attempts-1),1000),undefined,{signal});
          }
        }
        for (const [offset,row] of batch.entries()) {
          results[start+offset]={id:row.id,ordinal:start+offset,status:'indexed',stage:'upsert',attempts,retryable:false};
        }
      } catch (error) {
        const retryable=(error as {retryable?:boolean})?.retryable!==false;
        const errorCode=timedOut?'KB_KEYWORD_TIMEOUT':'KB_KEYWORD_WRITE_FAILED';
        for (const [offset,row] of batch.entries()) {
          results[start+offset]={id:row.id,ordinal:start+offset,status:'failed',stage:'upsert',attempts,retryable,errorCode};
        }
      }
    }
  };
  await Promise.all(Array.from({length:Math.min(concurrency,Math.ceil(records.length/batchSize))},worker));
  signal?.throwIfAborted();
  return records.map((row,ordinal)=>results[ordinal]??{
    id:row.id,ordinal,status:'failed',stage:'upsert',attempts:0,retryable:true,errorCode:'KB_KEYWORD_NOT_SCHEDULED',
  });
}
