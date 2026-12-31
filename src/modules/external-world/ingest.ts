import type pg from 'pg';
import type { WorldArticle, WorldBlock, WorldChunk, WorldStore } from '../../integrations/search-index/world.js';
import { canonical } from '../../lib/crypto.js';
import { claim, reserve, type ItemStage, type Lease } from './ledger.js';
import { operation, type IndexPlan, type SavePlan } from './ingest-plan.js';
import { buildChunks, ensure, ids, indexSpec, inputHash, manifest, restoreSources, sourceIds, splitMaterial, WorldConflict } from './material.js';
import { type WorldMaterial, type WorldItem, WorldProviderError } from './provider.js';
import { cancelWaitingWorldAsr, worldTranscript } from './asr.js';
import { mayFetchWorldDetail } from './discovery.js';
import { directory, readSources } from './read.js';

interface DetailProvider {
  remote?:boolean;
  detail(item:WorldItem,signal:AbortSignal,lease:Lease):Promise<WorldMaterial|'transcribe'|'waiting_asr'>;
}

async function current(store:WorldStore, lease:Lease) {
  const {head,withdrawn} = await directory(store,lease.id,lease.signal);
  ensure(!withdrawn && (!head || (head.platform===lease.item.platform && head.source_url===lease.item.source_url &&
    head.platform_item_id===lease.item.platform_item_id && head.access_mode==='public')), 'WORLD_DIRECTORY_CONFLICT');
  return head;
}

async function detail(lease:Lease, provider?:DetailProvider) {
  if (lease.item.asr_material && lease.item.next_action!=='fetch') return worldTranscript(lease);
  if (!provider) throw new WorldProviderError('WORLD_SOURCE_UNAVAILABLE');
  const {platform,platform_item_id,source_url} = lease.item;
  // Remote adapters recheck the source at each outbound request.
  if (!provider.remote && !await mayFetchWorldDetail(lease.pool,lease.id,lease.item.lease_token)) {
    throw new WorldProviderError('WORLD_SOURCE_PAUSED');
  }
  // Video extraction has its own deadline. The lease ends at ASR registration.
  const signal = provider.remote ? lease.signal : AbortSignal.any([lease.signal,AbortSignal.timeout(15_000)]);
  const material = await provider.detail({platform,platformItemId:platform_item_id,sourceUrl:source_url},signal,lease);
  signal.throwIfAborted();
  return material;
}

async function publish(lease:Lease, store:WorldStore, next:WorldArticle, matchesBase:(head?:WorldArticle)=>boolean) {
  if (lease.item.asr_material && !await mayFetchWorldDetail(lease.pool,lease.id,lease.item.lease_token)) {
    throw new WorldProviderError('WORLD_SOURCE_PAUSED');
  }
  const intended=canonical(next);
  await lease.serialized(async client => {
    const head = await current(store,lease);
    if (canonical(head ?? null)===intended) return;
    ensure(matchesBase(head),'WORLD_STALE_HEAD');
    // Never issue another REPLACE while an earlier request might still arrive.
    // On lost ACK the next attempt can confirm the exact intended head above.
    const marked = await client.query(`UPDATE world_ingest_items SET
      pending_plan=jsonb_set(pending_plan,'{switching}','true'::jsonb)
      WHERE article_id=$1 AND lease_token=$2 AND lease_until>clock_timestamp()
        AND revoked_at IS NULL AND pending_plan IS NOT NULL AND NOT (pending_plan ? 'switching')`,
      [lease.id,lease.item.lease_token]);
    if (!marked.rowCount) throw new Error('WORLD_HEAD_UNCONFIRMED');
    await store.replaceArticle(next,lease.signal);
    if (canonical(await current(store,lease) ?? null)!==intended) throw new Error('WORLD_HEAD_UNCONFIRMED');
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
  if (material==='waiting_asr') return;
  if (material==='transcribe') return lease.deferAudio();
  const sources = splitMaterial(lease.id,material);
  if (head && !sources.length) return confirm(lease,head,!!lease.item.asr_material || provider?.remote);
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
    return {stage:'save',head:next,expected:head?.input_hash ?? null,hashes:blocks.map(b=>b.block_hash),
      metadataFinal:!!lease.item.asr_material || !!provider?.remote};
  });
  await save(lease,store,plan,provider,blocks);
}

async function save(lease:Lease, store:WorldStore, plan:SavePlan, provider?:DetailProvider, fresh?:WorldBlock[]) {
  const head = plan.head;
  ensure(head.article_id===lease.id && head.id===2*lease.id && head.record_kind==='head' && head.withdrawn_ms===0 &&
    head.platform_item_id===lease.item.platform_item_id && head.source_url===lease.item.source_url &&
    head.platform===lease.item.platform && head.access_mode==='public' && !head.active_build_id && !head.index_spec);
  const parts = manifest(head);
  const range = sourceIds(parts);
  ensure(range.length===plan.hashes.length);
  if (range.length) {
    // Only resumed ranges can be partially written. Fresh IDs use INSERT, never REPLACE.
    let rows = fresh ? [] : await store.readBlocks(range,lease.signal);
    const existing = rows.length ? new Map(rows.map(block=>[block.id,block])) : undefined;
    if (existing) {
      for (const [i,id] of range.entries()) {
        const block = existing.get(id);
        if (block) ensure(block.article_id===lease.id && block.block_hash===plan.hashes[i]);
      }
    }
    if (rows.length!==range.length) {
      if (!fresh) {
        const material = await detail(lease,provider);
        if (material==='waiting_asr') return;
        if (material==='transcribe') return lease.deferAudio();
        const recovered = splitMaterial(lease.id,material,range[0]);
        ensure(canonical(recovered.map(s=>s.info))===canonical(parts),'WORLD_CHANGED_SOURCE');
        fresh = recovered.flatMap(s=>s.blocks);
      }
      ensure(fresh.length===range.length && fresh.every((b,i)=>b.id===range[i] && b.block_hash===plan.hashes[i]));
      await store.insertBlocks(existing ? fresh.filter(b=>!existing.has(b.id)) : fresh,lease.signal);
      rows = await store.readBlocks(range,lease.signal);
    }
    // Ordered reads can verify a complete retry directly, without another round trip.
    restoreSources(lease.id,parts,rows);
  }
  await publish(lease,store,head,prior=>!prior ? plan.expected===null :
    prior.material_state==='metadata_only' && !prior.active_build_id && prior.input_hash===plan.expected);
  // A failover worker may have no provider. Old plans can still carry the debit.
  await confirm(lease,head,plan.metadataFinal ?? (!!plan.remote_rounds || !!provider?.remote));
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

async function index(lease:Lease,store:WorldStore,previous?:IndexPlan) {
  const head = await current(store,lease);
  ensure(head && head.input_hash===lease.item.input_hash && head.material_state==='complete');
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
  const chunks = await buildChunks(head,await readSources(store,head,lease.signal),1,1,lease.signal);
  const plan = previous ?? await lease.prepare<IndexPlan>(async tx => {
    const build=await reserve(tx,'build',1);
    // A restored PG counter must never append rows to the already visible build.
    ensure(build>head.active_build_id,'WORLD_BUILD_REGRESSION');
    return {stage:'index',input:head.input_hash,previous:head.active_build_id,spec:indexSpec,
      build,first:await reserve(tx,'chunk',chunks.length),count:chunks.length};
  });
  ensure(plan.spec===indexSpec && plan.input===head.input_hash && plan.count===chunks.length &&
    (head.active_build_id===plan.previous || head.active_build_id===plan.build),'WORLD_STALE_BUILD');
  chunks.forEach((c,i)=>{ c.id=plan.first+i; c.build_id=plan.build; });
  const range = ids(plan.first,plan.count);
  let missing = chunks;
  if (previous) {
    const rows = await store.readChunks(range,lease.signal);
    const saved = new Map(rows.map(row=>[row.id,row]));
    missing = chunks.filter(c=>{
      const existing = saved.get(c.id);
      if (existing) ensure(canonical(existing)===canonical(attributes(c)));
      return !existing;
    });
  }
  if (missing.length) {
    await store.insertChunks(missing,lease.signal);
    const verified = await store.readChunks(range,lease.signal);
    ensure(verified.length===chunks.length && verified.every((row,i)=>canonical(row)===canonical(attributes(chunks[i]!))));
  }
  // input_hash excludes publication time and attribution. Replacing the head
  // from a stale snapshot would silently overwrite those fields.
  await publish(lease,store,{...head,active_build_id:plan.build,index_spec:plan.spec},
    prior=>canonical(prior ?? null)===canonical(head));
  return indexed(lease,plan);
}

function indexed(lease:Lease,plan:IndexPlan) {
  // Keep the previous build for in-flight reads. A crash here resumes the same plan.
  if (plan.previous) return lease.finish('reconcile',plan.input,[],300_000,
    {stage:'cleanup',previous:plan.previous,current:plan.build});
  return lease.finish('idle',plan.input);
}

async function execute(lease:Lease,store:WorldStore,provider?:DetailProvider) {
  const plan=operation(lease.item);
  const hash=lease.item.input_hash;
  if (plan.stage==='revoke') {
    await cancelWaitingWorldAsr(lease);
    await lease.serialized(async ()=>{
      if (!(await directory(store,lease.id,lease.signal)).withdrawn) {
        await store.insertWithdrawal(lease.id,plan.at.getTime(),lease.signal);
        ensure((await directory(store,lease.id,lease.signal)).withdrawn);
      }
    });
    return lease.finish('blocked',hash,['withdrawn']);
  }
  if (plan.stage==='cleanup') {
    ensure(hash);
    await lease.serialized(async ()=>{
      const head=await current(store,lease);
      ensure(head?.active_build_id===plan.current && head.input_hash===hash);
      await store.removeBuild(lease.id,plan.previous,lease.signal);
    });
    return lease.finish('idle',hash);
  }
  switch (plan.stage) {
    case 'save': return save(lease,store,plan,provider);
    case 'index': return index(lease,store,plan.resume);
    case 'fetch': return fetchAndSave(lease,store,provider);
  }
}

export async function processWorldItem(pool:pg.Pool,store:WorldStore,articleId:number,provider?:DetailProvider,stage?:ItemStage) {
  const lease = await claim(pool,articleId,stage);
  if (!lease) return 'skipped';
  try {
    await lease.run(()=>execute(lease,store,provider));
    return 'done';
  } catch (error) {
    const code = error instanceof Error && error.message==='WORLD_HEAD_UNCONFIRMED' ? error.message :
      error instanceof WorldConflict ? error.message :
      error instanceof WorldProviderError ? error.code : 'WORLD_IO_FAILED';
    const exhausted = lease.remoteBudgetSpent && error instanceof WorldProviderError &&
      !['WORLD_ASR_WAITING','WORLD_SOURCE_PAUSED','WORLD_SOURCE_UNAVAILABLE','WORLD_PROVIDER_NOT_CONFIGURED'].includes(code);
    await lease.fail(code,error instanceof WorldConflict || (error instanceof WorldProviderError && (error.blocked || !!exhausted)),
      error instanceof WorldProviderError ? error.retryAfterMs : undefined);
    if (code==='WORLD_ASR_WAITING' || (code==='WORLD_ENDPOINT_DEFERRED' && !exhausted)) return 'skipped';
    throw error;
  }
}
