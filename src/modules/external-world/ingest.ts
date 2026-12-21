import type pg from 'pg';
import type { WorldArticle, WorldBlock, WorldChunk, WorldStore } from '../../integrations/search-index/world.js';
import { canonical } from '../../lib/crypto.js';
import { claim, reserve, type IndexPlan, type Lease, type SavePlan } from './ledger.js';
import { buildChunks, ensure, ids, indexSpec, inputHash, manifest, splitMaterial, WorldConflict } from './material.js';
import { type WorldProvider, WorldProviderError } from './provider.js';
import { mayFetchWorldDetail } from './discovery.js';
import { directory, readSources } from './read.js';

type DetailProvider = Pick<WorldProvider,'detail'|'remote'>;

async function current(store:WorldStore, lease:Lease) {
  const {head,withdrawn} = await directory(store,lease.id,lease.signal);
  ensure(!withdrawn && (!head || (head.platform===lease.item.platform &&
    head.platform_item_id===lease.item.platform_item_id && head.access_mode==='public')), 'WORLD_DIRECTORY_CONFLICT');
  return head;
}

async function detail(lease:Lease, provider?:DetailProvider) {
  if (!provider) throw new WorldProviderError('WORLD_SOURCE_UNAVAILABLE');
  const {platform,platform_item_id,source_url} = lease.item;
  if (!await mayFetchWorldDetail(lease.pool,lease.id,lease.item.lease_token)) throw new WorldProviderError('WORLD_SOURCE_PAUSED');
  // Video extraction and transcription have their own deadlines. Lease renewal covers both.
  const signal = provider.remote ? lease.signal : AbortSignal.any([lease.signal,AbortSignal.timeout(15_000)]);
  const material = await provider.detail({platform,platformItemId:platform_item_id,sourceUrl:source_url},signal,lease);
  signal.throwIfAborted();
  return material;
}

async function publish(lease:Lease, store:WorldStore, next:WorldArticle, expected:string|null, build:number) {
  await lease.serialized(async client => {
    const head = await current(store,lease);
    if (canonical(head ?? null)===canonical(next)) return;
    ensure((head?.input_hash ?? null)===expected && (head?.active_build_id ?? 0)===build,'WORLD_STALE_HEAD');
    // Never issue another REPLACE while an earlier request might still arrive.
    // On lost ACK the next attempt can confirm the exact intended head above.
    const marked = await client.query(`UPDATE world_ingest_items SET
      pending_plan=jsonb_set(pending_plan,'{switching}','true'::jsonb)
      WHERE article_id=$1 AND lease_token=$2 AND lease_until>clock_timestamp()
        AND revoked_at IS NULL AND pending_plan IS NOT NULL AND NOT (pending_plan ? 'switching')`,
      [lease.id,lease.item.lease_token]);
    if (!marked.rowCount) throw new Error('WORLD_HEAD_UNCONFIRMED');
    await store.replaceArticle(next,lease.signal);
    if (canonical(await current(store,lease) ?? null)!==canonical(next)) throw new Error('WORLD_HEAD_UNCONFIRMED');
  });
}

async function fetchAndSave(lease:Lease, store:WorldStore, provider?:DetailProvider) {
  const head = await current(store,lease);
  if (head?.material_state==='complete') {
    await readSources(store,head,lease.signal);
    return confirm(lease,head);
  }
  if (head) manifest(head);
  const material = await detail(lease,provider);
  const sources = splitMaterial(lease.id,material);
  if (head && !sources.length) return confirm(lease,head,provider?.remote);
  const blocks = sources.flatMap(s=>s.blocks);
  const item = lease.item;
  const plan = await lease.prepare<SavePlan>(async tx => {
    const offset = blocks.length ? (await reserve(tx,'block',blocks.length))-1 : 0;
    for (const block of blocks) block.id += offset;
    const parts = sources.map(s=>({...s.info,first_block_id:s.info.first_block_id+offset}));
    const fields = {title_raw:head?.title_raw || material.title, description_raw:head?.description_raw || material.description,
      topics_json:head?.topics_json ?? JSON.stringify(material.topics)};
    const next:WorldArticle = { ...fields, id:2*lease.id, article_id:lease.id, record_kind:'head',
      platform:item.platform, platform_item_id:item.platform_item_id, source_url:item.source_url,
      author_name:material.author, cover_url:material.coverUrl, media_kind:material.mediaKind,
      published_ms:material.publishedMs || head?.published_ms || 0, first_seen_ms:item.first_seen_at.getTime(),
      last_seen_ms:item.last_seen_at.getTime(), collected_ms:head?.collected_ms ?? Date.now(),
      material_state:parts.length ? 'complete':'metadata_only', parts_json:JSON.stringify(parts),
      input_hash:inputHash(fields,parts), active_build_id:0, index_spec:'', access_mode:'public',withdrawn_ms:0 };
    return {stage:'save',head:next,expected:head?.input_hash ?? null,hashes:blocks.map(b=>b.block_hash)};
  });
  await save(lease,store,plan,provider,blocks);
}

async function save(lease:Lease, store:WorldStore, plan:SavePlan, provider?:DetailProvider, fresh?:WorldBlock[]) {
  const head = plan.head;
  ensure(head.article_id===lease.id && head.platform_item_id===lease.item.platform_item_id &&
    head.platform===lease.item.platform && head.access_mode==='public' && !head.active_build_id);
  const parts = manifest(head);
  const range = parts.flatMap(part=>ids(part.first_block_id,part.block_count));
  ensure(range.length===plan.hashes.length);
  if (range.length) {
    const existing = new Map((await store.readBlocks(range,lease.signal)).map(block=>[block.id,block]));
    for (const [i,id] of range.entries()) {
      const block = existing.get(id);
      if (block) ensure(block.article_id===lease.id && block.block_hash===plan.hashes[i]);
    }
    if (existing.size!==range.length) {
      // Retrying an interrupted write may need the provider. Never join different inputs.
      if (!fresh) {
        const material = await detail(lease,provider);
        const recovered = splitMaterial(lease.id,material,range[0]);
        ensure(canonical(recovered.map(s=>s.info))===canonical(parts),'WORLD_CHANGED_SOURCE');
        fresh = recovered.flatMap(s=>s.blocks);
      }
      ensure(fresh.length===range.length && fresh.every((b,i)=>b.id===range[i] && b.block_hash===plan.hashes[i]));
      await store.insertBlocks(fresh.filter(b=>!existing.has(b.id)),lease.signal);
    }
    await readSources(store,head,lease.signal);
  }
  await publish(lease,store,head,plan.expected,0);
  await confirm(lease,head,provider?.remote);
}

function confirm(lease:Lease,head:WorldArticle,remote=false) {
  if (head.material_state==='metadata_only') {
    // A complete lookup of an image-only note or silent video has no indexable text.
    if (remote) return lease.finish('idle',head.input_hash,['article_collected']);
    return lease.finish('fetch',head.input_hash,['article_collected'],6*3600_000);
  }
  return lease.finish(head.active_build_id?'idle':'index',head.input_hash,['article_collected','content_ready']);
}

function attributes(row:WorldChunk):WorldChunk {
  return {id:row.id,article_id:row.article_id,build_id:row.build_id,part:row.part,ordinal:row.ordinal,
    first_block_id:row.first_block_id,last_block_id:row.last_block_id,fragment_hash:row.fragment_hash,
    platform:row.platform,published_ms:row.published_ms,start_utf16:row.start_utf16,end_utf16:row.end_utf16};
}

async function index(lease:Lease,store:WorldStore) {
  const head = await current(store,lease);
  ensure(head && head.input_hash===lease.item.input_hash && head.material_state==='complete');
  const pending = lease.item.pending_plan;
  let previous = pending?.stage==='index' ? pending : undefined;
  ensure(!pending || previous);
  const sources = await readSources(store,head,lease.signal);
  if (previous) {
    ensure(previous.input===head.input_hash);
    if (previous.build===head.active_build_id) {
      ensure(previous.spec===head.index_spec && previous.switching);
      // A confirmed pointer alone cannot prove the indexed rows survived a crash.
      // Recheck the same range below. If the tokenizer changed, build from scratch.
    } else {
      ensure(previous.previous===head.active_build_id);
      if (previous.switching) throw new Error('WORLD_HEAD_UNCONFIRMED');
    }
    if (previous.spec!==indexSpec) previous=undefined;
  }
  const chunks = buildChunks(head,sources,1,1);
  const plan = previous ?? await lease.prepare<IndexPlan>(async tx => ({
    stage:'index' as const, input:head.input_hash, previous:head.active_build_id, spec:indexSpec,
    build:await reserve(tx,'build',1), first:await reserve(tx,'chunk',chunks.length), count:chunks.length,
  }));
  ensure(plan.spec===indexSpec && plan.input===head.input_hash && plan.count===chunks.length &&
    (head.active_build_id===plan.previous || head.active_build_id===plan.build),'WORLD_STALE_BUILD');
  chunks.forEach((c,i)=>{ c.id=plan.first+i; c.build_id=plan.build; });
  const range = ids(plan.first,plan.count);
  const saved = new Map((await store.readChunks(range,lease.signal)).map(row=>[row.id,row]));
  const missing = chunks.filter(c=>{
    const existing = saved.get(c.id);
    if (existing) ensure(canonical(existing)===canonical(attributes(c)));
    return !existing;
  });
  if (missing.length) await store.insertChunks(missing,lease.signal);
  const verified = await store.readChunks(range,lease.signal);
  ensure(verified.length===chunks.length && verified.every((row,i)=>canonical(row)===canonical(attributes(chunks[i]!))));
  await publish(lease,store,{...head,active_build_id:plan.build,index_spec:plan.spec},plan.input,plan.previous);
  return indexed(lease,plan);
}

function indexed(lease:Lease,plan:IndexPlan) {
  // Keep the previous build for in-flight reads. A crash here resumes the same plan.
  if (plan.previous) return lease.finish('reconcile',plan.input,[],300_000,
    {stage:'cleanup',previous:plan.previous,current:plan.build});
  return lease.finish('idle',plan.input);
}

async function execute(lease:Lease,store:WorldStore,provider?:DetailProvider) {
  const {next_action:action,pending_plan:plan,revoked_at:revoked,input_hash:hash} = lease.item;
  if (action==='revoke') {
    ensure(revoked);
    await lease.serialized(async ()=>{
      if (!(await directory(store,lease.id,lease.signal)).withdrawn) {
        await store.insertWithdrawal(lease.id,revoked.getTime(),lease.signal);
        ensure((await directory(store,lease.id,lease.signal)).withdrawn);
      }
    });
    return lease.finish('blocked',hash,['withdrawn']);
  }
  if (plan?.stage==='cleanup') {
    await lease.serialized(async ()=>{
      ensure((await current(store,lease))?.active_build_id===plan.current && plan.previous!==plan.current);
      await store.removeBuild(lease.id,plan.previous,lease.signal);
    });
    return lease.finish('idle',hash);
  }
  if (plan?.stage==='save') return save(lease,store,plan,provider);
  if (plan?.stage==='index' || action==='index' || action==='repair') return index(lease,store);
  ensure(action==='fetch' && (!plan || ('remote_rounds' in plan && Object.keys(plan).length===1)));
  await fetchAndSave(lease,store,provider);
}

export async function processWorldItem(pool:pg.Pool,store:WorldStore,articleId:number,provider?:DetailProvider) {
  const lease = await claim(pool,articleId);
  if (!lease) return 'skipped';
  try {
    await lease.run(()=>execute(lease,store,provider));
    return 'done';
  } catch (error) {
    const code = error instanceof Error && error.message==='WORLD_HEAD_UNCONFIRMED' ? error.message :
      error instanceof WorldConflict ? error.message :
      error instanceof WorldProviderError ? error.code : 'WORLD_IO_FAILED';
    const exhausted = provider?.remote && lease.item.attempts>=4 && error instanceof WorldProviderError &&
      !['WORLD_ASR_WAITING','WORLD_SOURCE_PAUSED','WORLD_SOURCE_UNAVAILABLE','WORLD_PROVIDER_NOT_CONFIGURED'].includes(code);
    await lease.fail(code,error instanceof WorldConflict || (error instanceof WorldProviderError && (error.blocked || !!exhausted)),
      error instanceof WorldProviderError ? error.retryAfterMs : undefined);
    if (code==='WORLD_ASR_WAITING') return 'skipped';
    throw error;
  }
}
