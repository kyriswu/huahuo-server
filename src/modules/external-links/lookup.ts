import { randomUUID } from 'node:crypto';
import { Queue, QueueEvents, type Job } from 'bullmq';
import { Redis } from 'ioredis';
import type { AppConfig } from '../../config/config.js';
import { digest, seal, unseal } from '../../lib/crypto.js';
import type { Dependencies } from '../../plugins/dependencies.js';
import type { WorkIdentity, Lookup } from './types.js';
import { collectedKey, readCollectedNote } from './collected.js';

// A cache-only ticket deliberately has no paid lookup target, including for older Workers.
type Request = {target:WorkIdentity} | {collectedId:string};

export const linkLookupJob='external-link.lookup';
const ticket=(prefix:string,id:string)=>prefix+':links:ticket:'+id;
// Leave time for the API's final anonymous page check within its 20 second budget.
const waitMs=12_000;

// A caller can now supply arbitrary work IDs. Bound paid acquisitions per
// account across API replicas, after the per-work lock has been acquired.
export async function reserveLookup(cache:Dependencies['cache'],prefix:string,userId:string) {
  const key=prefix+':links:budget:'+digest(userId);
  const result=await cache?.multi?.().incr(key).expire(key,60,'NX').exec();
  const count=result?.[0]?.[1];
  return typeof count==='number' && count<=10 && !result?.[1]?.[0];
}

// A short-lived, single-use key lets exactly one Worker claim a paid lookup.
// Neither the input nor the result in BullMQ's event history contains a raw URL.
export async function handleLookup(job:Pick<Job,'id'|'data'>, prefix:string,
  cache:Dependencies['cache'], lookup:Lookup, collectionSecret?:string) {
  if (!job.id || !cache?.getdel || typeof job.data!=='string') return null;
  const key=await cache.getdel(ticket(prefix,job.id));
  if (!key) return null;
  try {
    const request=unseal<Request & {until:number}>(job.data,key);
    const remaining=request.until-Date.now();
    if (remaining<250 || remaining>waitMs) return null;
    const url='collectedId' in request
      ? await readCollectedNote(cache,prefix,collectionSecret,request.collectedId)
      : await lookup(request.target,AbortSignal.timeout(remaining));
    return url ? seal(url,key) : null;
  } catch {
    // No retries, and no provider response in queue failures.
    return null;
  }
}

export class LinkLookupClient {
  private readonly connection: Redis;
  private readonly queue: Queue;
  private readonly events: QueueEvents;
  constructor(private readonly prefix:string, redisQueueUrl:string, private readonly cache:NonNullable<Dependencies['cache']>) {
    this.connection=new Redis(redisQueueUrl,{maxRetriesPerRequest:1,connectTimeout:1500,commandTimeout:2000});
    this.connection.on('error',()=>undefined);
    this.queue=new Queue('extraction',{connection:this.connection,prefix});
    this.events=new QueueEvents('extraction',{connection:{url:redisQueueUrl,maxRetriesPerRequest:null},prefix});
    this.queue.on('error',()=>undefined);
    this.events.on('error',()=>undefined);
  }

  lookup(target:WorkIdentity, signal:AbortSignal) {
    return this.submit({target:{platform:target.platform,itemId:target.itemId}},signal);
  }

  collected(collectedId:string,signal:AbortSignal) {
    return this.submit({collectedId},signal);
  }

  private async submit(request:Request,signal:AbortSignal) {
    const jobId=randomUUID(),key=randomUUID(),slot=ticket(this.prefix,jobId);
    const revoke=()=>{void this.cache.del?.(slot).catch(()=>undefined);};
    signal.throwIfAborted();
    await this.cache.set(slot,key,'PX',waitMs);
    signal.addEventListener('abort',revoke,{once:true});
    try {
      signal.throwIfAborted();
      const data=seal({...request,until:Date.now()+waitMs},key);
      const job=await this.queue.add(linkLookupJob,data,{
        jobId,attempts:1,removeOnComplete:{age:60,count:1000},removeOnFail:true,
      });
      const encrypted:unknown=await job.waitUntilFinished(this.events,waitMs);
      if (typeof encrypted==='string' && !signal.aborted) return unseal<string>(encrypted,key);
    } finally {
      signal.removeEventListener('abort',revoke);
      revoke();
    }
  }

  async close() {
    try { await Promise.all([this.events.close(),this.queue.close()]); }
    finally { this.connection.disconnect(); }
  }
}

export function linkLookup(config:AppConfig,cache:Dependencies['cache']) {
  let client:LinkLookupClient | undefined;
  return {
    async collected(id:string,signal:AbortSignal) {
      if (!cache || !await cache.get(collectedKey(config.queuePrefix,id)).catch(()=>null)) return;
      client??=new LinkLookupClient(config.queuePrefix,config.redisQueueUrl,cache);
      return client.collected(id,signal);
    },
    async lookup(target:WorkIdentity,signal:AbortSignal) {
      if (!cache) return;
      client??=new LinkLookupClient(config.queuePrefix,config.redisQueueUrl,cache);
      return client.lookup(target,signal);
    },
    async close(){ await client?.close(); },
  };
}
