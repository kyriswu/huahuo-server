import { randomUUID } from 'node:crypto';
import { Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { expect, it, vi } from 'vitest';
import { seal, unseal } from '../../src/lib/crypto.js';
import { handleLookup, linkLookupJob, LinkLookupClient } from '../../src/modules/external-links/lookup.js';
import { createLinkProvider } from '../../src/modules/external-links/provider.js';
import type { LinkTarget, Lookup } from '../../src/modules/external-links/types.js';

it('returns an encrypted one-shot link lookup across BullMQ and never charges for stale or replayed jobs',async()=>{
  const {REDIS_CACHE_URL:cacheUrl,REDIS_QUEUE_URL:queueUrl} = process.env;
  if (!cacheUrl || !queueUrl || !/^redis:\/\/127\.0\.0\.1:\d+\/14$/u.test(cacheUrl)
      || queueUrl !== cacheUrl.replace(/14$/u,'15')) throw Error('ISOLATED_REDIS_REQUIRED');
  const prefix = 'world-link-'+randomUUID();
  const cache = new Redis(cacheUrl);
  const connection = new Redis(queueUrl,{maxRetriesPerRequest:null});
  const client = new LinkLookupClient(prefix,queueUrl,cache);
  const target: LinkTarget = {platform:'xiaohongshu',scope:'url:'+randomUUID(),
    itemId:'a'.repeat(24),sourceUrl:'https://xhslink.com/o/old-share'};
  const url = 'https://www.xiaohongshu.com/discovery/item/'+target.itemId+'?xsec_token=new-token&xsec_source=pc_search';
  const http=vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({code:0,data:[{note_list:[{id:target.itemId,title:'original-public-title'}]}]}))
    .mockResolvedValueOnce(Response.json({code:0,data:{items:[
    {model_type:'note',note:{id:target.itemId,xsec_token:'new-token'}},
  ]}}));
  const lookup=vi.fn<Lookup>(createLinkProvider({justOneApiToken:'mock-credential',externalLinkProviders:{xiaohongshu:'justone'}},http));
  const worker = new Worker('extraction',async job=>{
    expect(job.name).toBe(linkLookupJob);
    const result = await handleLookup(job,prefix,cache,lookup);
    expect(await handleLookup(job,prefix,cache,lookup)).toBeNull();
    return result;
  },{prefix,connection});
  try {
    await worker.waitUntilReady();
    expect(await client.lookup(target,AbortSignal.timeout(12_000))).toBe(url);
    expect(lookup).toHaveBeenCalledWith({platform:target.platform,itemId:target.itemId},expect.any(AbortSignal));
    expect(new URL(String(http.mock.calls[1]![0])).searchParams.get('keyword')).toBe('original-public-title');

    const [id] = await connection.zrange(prefix+':extraction:completed',0,-1);
    expect(id).toBeTruthy();
    const job = await connection.hgetall(prefix+':extraction:'+id);
    const events = await connection.xrange(prefix+':extraction:events','-','+');
    expect(job.data && job.returnvalue).toBeTruthy();
    expect(events.length).toBeGreaterThan(0);
    expect(JSON.stringify({job,events})).not.toMatch(/old-share|new-token|xsec_token|original-public-title|mock-credential/u);
    expect(await cache.get(prefix+':links:ticket:'+id)).toBeNull();

    const expired = randomUUID(), key = randomUUID();
    await cache.set(prefix+':links:ticket:'+expired,key,'PX',10_000);
    const data = seal({target,until:Date.now()-1},key);
    expect(await handleLookup({id:expired,data},prefix,cache,lookup)).toBeNull();
    expect(await cache.get(prefix+':links:ticket:'+expired)).toBeNull();
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(http).toHaveBeenCalledTimes(2);

    // During the Worker-first rollout the old API can still issue a 10 s ticket.
    const oldId=randomUUID(), oldKey=randomUUID();
    const oldTarget={...target,scope:'public',sourceUrl:'',title:'previous-title',trustedTitle:true};
    const oldJob={id:oldId,data:seal({target:oldTarget,until:Date.now()+10_000},oldKey)};
    await cache.set(prefix+':links:ticket:'+oldId,oldKey,'PX',10_000);
    http.mockResolvedValueOnce(Response.json({code:0,data:[{note_list:[{id:target.itemId,title:'current-title'}]}]}))
      .mockResolvedValueOnce(Response.json({code:0,data:{items:[
        {model_type:'note',note:{id:target.itemId,xsec_token:'new-token'}},
      ]}}));
    const response=await handleLookup(oldJob,prefix,cache,lookup);
    expect(unseal<string>(response!,oldKey)).toBe(url);
    expect(new URL(String(http.mock.calls[3]![0])).searchParams.get('keyword')).toBe('current-title');
    expect(await handleLookup(oldJob,prefix,cache,lookup)).toBeNull();
    expect(http).toHaveBeenCalledTimes(4);
  } finally {
    await Promise.all([worker.close(),client.close()]);
    cache.disconnect();
    connection.disconnect();
  }
},20_000);
