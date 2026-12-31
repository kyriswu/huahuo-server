import { collectionProviderPrefix } from '../data-providers/collection.js';
import { coolingDown, recordFailure, searchCooldowns, searchRoute } from './backoff.js';
import { randomUUID } from 'node:crypto';
import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import type pg from 'pg';
import { digest } from '../../lib/crypto.js';
import { platforms, type Platform } from '../collection-config/plan.js';
import { transaction } from '../identity/store.js';
import { lockDictionary } from '../system-tags/service.js';
import { canonicalWorkUrl, WorldProviderError, type WorldProvider } from './provider.js';
import { canSwitchEndpoint } from './routing.js';
import { deferSearchVendor, searchProgress, selectSearchVendor, useSearchVendor } from './search-failover.js';

interface Topic {
  source_key: string;
  platform: Platform;
  providers?:unknown;
  tagId: string;
  keyword: string;
  quota: number;
  times: number[];
  now: Date;
}

// Only an open scan may issue a continuation. Its counters are untrusted JSONB
// until decoded here, including after a restart or an upgrade.
const count = Type.Integer({minimum:0, maximum:20_000}); // 200 pages × 100 raw hits
const openScan = Type.Object({
  config_rev:Type.String(), provider_rev:Type.Optional(Type.String()), scan_id:Type.String({minLength:1}),
  claimed_minute:Type.Optional(Type.Integer({minimum:0})), // absent in older scans
  next_page:count, pages_done:count, requests:Type.Integer({minimum:0,maximum:200}),
  search:Type.Optional(searchProgress),
  cursor:Type.Optional(Type.String()), seen_ids:Type.Array(Type.String({minLength:1,maxLength:128}),{maxItems:1000}),
  items_seen:count, valid_count:count, new_count:count, invalid_items:count, duplicate_items:count,
  excess_items:Type.Literal(0), stagnant_pages:Type.Integer({minimum:0,maximum:1}),
  attempts:Type.Integer({minimum:0,maximum:2}), last_error_code:Type.Optional(Type.String()),
}, {additionalProperties:false});
type Scan = Static<typeof openScan>;

function validCursor(cursor: unknown) {
  return cursor === undefined || (typeof cursor === 'string' && cursor.length>0 && Buffer.byteLength(cursor)<=4096 &&
    !/[\p{Cc}\p{Surrogate}]|:\/\//u.test(cursor));
}

export function resumeWorldScan(state: Record<string,unknown>, quota: number): Scan | 'new' | 'invalid' {
  if (Object.keys(state).every(k=>k==='config_rev' || k==='claimed_minute')) return 'new';
  // A terminal record cannot simultaneously carry a live continuation.
  const {stop_reason,completed_at,interrupted_at} = state;
  if (typeof stop_reason==='string' && !('seen_ids' in state || 'cursor' in state)) {
    const ended = completed_at ?? interrupted_at;
    const reasons = completed_at ? ['quota','exhausted','no_progress','budget'] : ['source_changed','budget','failed'];
    return !(completed_at && interrupted_at) && typeof ended==='string' && Number.isFinite(Date.parse(ended)) &&
      reasons.includes(stop_reason) ? 'new' : 'invalid';
  }
  if (!Value.Check(openScan,state) || !validCursor(state.cursor)) return 'invalid';
  const progress=state.search;
  if ((!state.requests && !progress?.deferred.length) || !state.next_page ||
      state.pages_done+1!==state.next_page+(progress?.pages_before??0) ||
      (progress?.items_before??0)>state.items_seen || state.pages_done+state.attempts>state.requests ||
      state.pages_done+(progress?.failed.length??0)>state.requests ||
      state.valid_count>=quota || state.new_count>state.valid_count || state.seen_ids.length!==state.valid_count ||
      new Set(state.seen_ids).size!==state.valid_count ||
      state.items_seen!==state.valid_count+state.invalid_items+state.duplicate_items) return 'invalid';
  return state;
}

const maxPageSize = 50;
const revision = (t: Topic) => digest(JSON.stringify([t.platform, t.tagId, t.keyword, t.quota, t.times]));

// Two extra requests for overlap and crashes. Only actual failures that
// relinquish a vendor earn a replacement attempt, never a health deferral.
export function worldRequestLimit(quota: number, replacements=0) {
  return Math.min(200, Math.ceil(quota / 5) + 2 + Math.min(2,replacements));
}

function interrupt(scan: Scan, now: Date, reason: 'source_changed'|'budget'|'failed', code: string) {
  return {...scan, cursor:undefined, seen_ids:undefined, stop_reason:reason,
    interrupted_at:now.toISOString(), last_error_code:code};
}

const epochMinute = (date:Date) => Math.floor(date.getTime()/60_000);

// daily_minutes is a Beijing wall clock schedule, independent of the container timezone.
export function nextWorldRun(times: number[], now: Date, includeCurrent = false): Date {
  const minute = epochMinute(now);
  const local = (minute + 480) % 1440;
  const waits = times.map(t => (t - local + 1440) % 1440 || (includeCurrent ? 0 : 1440));
  return new Date((minute + Math.min(...waits)) * 60_000);
}

const enabledTopics = `
    SELECT t.platform || ':topic:' || t.tag_id::text AS source_key,
           t.platform, t.tag_id AS "tagId", p.name AS keyword,
           COALESCE(t.item_count, (c.platforms->t.platform->>'default_count')::integer) AS quota,
           (SELECT "values"->('${collectionProviderPrefix}' || t.platform) FROM runtime_configuration WHERE singleton) AS providers,
           c.daily_minutes AS times, statement_timestamp() AS now
      FROM collection_config c CROSS JOIN collection_topics t
      JOIN system_tags p ON p.id=t.tag_id AND p.enabled
      JOIN system_tags r ON r.id=p.parent_id AND r.enabled AND r.parent_id IS NULL
     WHERE c.singleton AND c.enabled AND (c.platforms->t.platform->>'enabled')::boolean`;

async function topics(tx: pg.PoolClient, supported: readonly Platform[], key?: string) {
  return (await tx.query<Topic>(`SELECT * FROM (${enabledTopics}) t
    WHERE t.platform=ANY($1::text[]) AND ($2::text IS NULL OR t.source_key=$2)`, [supported, key])).rows;
}

// The GPU collector and the submission fence also check the live dictionary.
// Pausing any one source leaves a work eligible if another source still owns it.
export const enabledWorldSource = `EXISTS (
  SELECT 1 FROM world_sources s JOIN (${enabledTopics}) topic
    ON topic.platform=s.platform AND topic.source_key=s.source_key
  WHERE s.enabled AND s.platform=i.platform
    AND (s.source_key=i.source_key OR s.source_key=ANY(i.source_keys)) )`;

export async function mayFetchWorldDetail(pool: Pick<pg.Pool,'query'>, articleId: number, token?:string): Promise<boolean> {
  if (!Number.isSafeInteger(articleId) || articleId < 1) return false;
  const result = await pool.query<{allowed: boolean}>(`
    SELECT EXISTS (
      SELECT 1 FROM world_ingest_items i
      WHERE i.article_id=$1 AND i.revoked_at IS NULL AND ${enabledWorldSource}
        AND ($2::uuid IS NULL OR (i.lease_token=$2 AND i.lease_until>clock_timestamp()))
    ) AS allowed`, [articleId,token ?? null]);
  return result.rows[0]?.allowed === true;
}

// next_run_at already encodes the next scheduled minute or a page/retry deadline.
// Prefer continuations without reloading the dictionary for each worker wake-up.
const dueSources = `SELECT source_key FROM world_sources
  WHERE enabled AND next_run_at<=now() AND (lease_until IS NULL OR lease_until<=now())
    AND source_key LIKE '%:topic:%'
  ORDER BY row_number() OVER (PARTITION BY platform
    ORDER BY (scan_state ? 'cursor') DESC, next_run_at, source_key), next_run_at, source_key LIMIT $1`;

const projected = new WeakMap<pg.Pool,string>();

export async function scheduledWorldSources(pool:pg.Pool, limit:number) {
  // This is a refresh hint, never an authorization. Workers verify live topics.
  // Use the DB clock so all scheduled minutes follow the same time source.
  const {rows} = await pool.query<{stamp:string; keys:string[]}>(`
    SELECT date_trunc('minute',statement_timestamp())::text || '/' || updated_at::text AS stamp,
           ARRAY(${dueSources}) AS keys
      FROM collection_config WHERE singleton`,[limit]);
  const probe = rows[0];
  if (probe && projected.get(pool)===probe.stamp) return probe.keys;
  const keys = await syncWorldSources(pool,platforms,limit);
  // Only remember a successful commit. A concurrent config change will be
  // detected on the next tick even if it happened during this transaction.
  if (probe) projected.set(pool,probe.stamp);
  return keys;
}

/** Scheduler projection. Retain inactive rows because ingest records refer to their first source. */
export async function syncWorldSources(pool: pg.Pool, supported: readonly Platform[], limit = 100): Promise<string[]> {
  projected.delete(pool);
  return transaction(pool, async tx => {
    await lockDictionary(tx);
    const active = await topics(tx, supported);
    const desired = active.map(t => ({key:t.source_key, platform:t.platform, rev:revision(t)}));
    await tx.query(`UPDATE world_sources SET enabled=false, lease_token=NULL, lease_until=NULL
      WHERE enabled AND source_key LIKE '%:topic:%' AND NOT (source_key=ANY($1::text[]))`,
    [desired.map(t => t.key)]);
    if (!desired.length) return [];
    // All topics share the singleton schedule and statement timestamp. Read the
    // claimed minute from the conflict row, including a concurrent worker claim.
    const {times,now} = active[0]!;
    const slot = nextWorldRun(times,now,true);
    await tx.query(`
      INSERT INTO world_sources(source_key, platform, enabled, scan_state, next_run_at)
      SELECT d.key, d.platform, true, jsonb_build_object('config_rev', d.rev), $2::timestamptz
        FROM jsonb_to_recordset($1::jsonb) AS d(key text, platform text, rev text)
        LEFT JOIN world_sources s ON s.source_key=d.key
       WHERE s.enabled IS NOT TRUE OR s.scan_state->>'config_rev' IS DISTINCT FROM d.rev
      ON CONFLICT (source_key) DO UPDATE SET enabled=true, lease_token=NULL, lease_until=NULL,
        scan_state=EXCLUDED.scan_state || jsonb_strip_nulls(jsonb_build_object(
          'claimed_minute',world_sources.scan_state->'claimed_minute')),
        next_run_at=CASE WHEN world_sources.scan_state->>'claimed_minute'=$3 THEN $4::timestamptz
                         ELSE EXCLUDED.next_run_at END`,
    [JSON.stringify(desired),slot,epochMinute(slot),nextWorldRun(times,slot)]);
    const result = await tx.query<{source_key: string}>(dueSources,[limit]);
    return result.rows.map(row => row.source_key);
  });
}

function nextScan(state: Record<string,unknown>, due: Date, topic: Topic, provider: Omit<WorldProvider,'detail'>) {
  const decoded = resumeWorldScan(state,topic.quota);
  // A corrupt budget cannot be reset to zero. End this round without sending
  // the cursor upstream and recover at the next scheduled time.
  if (decoded==='invalid') return {config_rev:revision(topic),claimed_minute:epochMinute(topic.now),
    interrupted_at:topic.now.toISOString(),stop_reason:'failed',last_error_code:'WORLD_SCAN_INVALID'};
  const previous = decoded==='new' ? undefined : decoded;
  const provider_rev = provider.searchRevision?.(topic.platform,topic.providers) ?? provider.revision;
  const changed = previous && previous.provider_rev!==provider_rev;
  if (changed && previous.pages_done>0) return interrupt(previous,topic.now,'source_changed','WORLD_SOURCE_CHANGED');
  if (previous && previous.requests>=worldRequestLimit(topic.quota,changed?0:previous.search?.failed.length)) {
    return interrupt(previous,topic.now,'budget','WORLD_REQUEST_LIMIT');
  }
  // A first-page retry may change providers. Keep its paid attempts and
  // the original scheduled minute, independent of page and retry deadlines.
  const claimed_minute = previous?.claimed_minute ?? epochMinute(due);
  const requests = (previous?.requests ?? 0)+1;
  if (previous && !changed) return {...previous,claimed_minute,requests};
  const fresh:Scan = {
    scan_id:randomUUID(), config_rev:revision(topic), provider_rev, claimed_minute, requests,
    attempts:previous?.attempts ?? 0, next_page:1, pages_done:0, items_seen:0, seen_ids:[],
    invalid_items:0, valid_count:0, new_count:0, duplicate_items:0, excess_items:0, stagnant_pages:0,
  };
  return fresh;
}

async function claim(pool: pg.Pool, key: string, provider: Omit<WorldProvider,'detail'>, last:ReadonlySet<string>) {
  return transaction(pool, async tx => {
    const row = (await tx.query<{scan_state: Record<string,unknown>; platform: Platform; next_run_at: Date}>(`
      SELECT scan_state, platform, next_run_at FROM world_sources
       WHERE source_key=$1 AND enabled AND next_run_at<=now() AND (lease_until IS NULL OR lease_until<=now())
       FOR UPDATE SKIP LOCKED`, [key])).rows[0];
    if (!row) return;
    const [topic] = await topics(tx, provider.platforms, key);
    if (!topic || row.platform !== topic.platform || row.scan_state.config_rev !== revision(topic)) return;
    const vendors=provider.searchVendors?.(topic.platform,topic.providers,last);
    const configured = provider.remote && provider.searchRevision?.(topic.platform,topic.providers);
    if (!vendors && configured && await coolingDown(tx,configured)) return;
    const prior = nextScan(row.scan_state,row.next_run_at,topic,provider);
    if ('interrupted_at' in prior) {
      await tx.query(`UPDATE world_sources SET lease_token=NULL, lease_until=NULL, scan_state=$2, next_run_at=$3
        WHERE source_key=$1`, [key, JSON.stringify(prior), nextWorldRun(topic.times,topic.now)]);
      return;
    }
    const cooling=vendors ? await searchCooldowns(tx,topic.platform,vendors) : new Map<string,number>();
    const choice=vendors && selectSearchVendor(vendors,prior.search,topic.now.getTime(),cooling);
    if (choice?.retryAt) {
      await tx.query(`UPDATE world_sources SET lease_token=NULL, lease_until=NULL, next_run_at=$2
        WHERE source_key=$1`,[key,new Date(choice.retryAt)]);
      return;
    }
    const vendor=choice?.vendor;
    const route=vendor ? searchRoute(topic.platform,vendor) : configured;
    const scan:Scan=vendor ? useSearchVendor(prior,vendor) : prior;
    const token = randomUUID();
    await tx.query(`UPDATE world_sources SET lease_token=$2, lease_until=clock_timestamp()+interval '60 seconds',
      scan_state=$3 WHERE source_key=$1`, [key, token, JSON.stringify(scan)]);
    return {topic, token, scan, route, prior, vendors, cooling};
  });
}

async function listPage(provider: Omit<WorldProvider,'detail'>, topic: Topic, scan: Scan, signal: AbortSignal) {
  const {platform, keyword, tagId} = topic;
  const limit = Math.min(maxPageSize, topic.quota - scan.valid_count);
  const page = await provider.list({platform, keyword, tagId, limit, page:scan.next_page,
    offset:scan.items_seen-(scan.search?.items_before??0),cursor:scan.cursor,retry:scan.attempts>0,
    ...(provider.remote && provider.searchVendors && {scanId:scan.scan_id})}, signal, topic.providers, scan.search?.vendor);
  signal.throwIfAborted();
  if (!page || !Array.isArray(page.items) || typeof page.hasMore !== 'boolean') {
    throw new WorldProviderError('WORLD_PAGE_INVALID');
  }
  // Providers may return a fixed-size page regardless of the remaining quota.
  const raw = page.rawCount ?? page.items.length;
  const cursor = page.cursor;
  if (!Number.isSafeInteger(raw) || raw < page.items.length || raw > 100 || !validCursor(cursor)) {
    throw new WorldProviderError('WORLD_PAGE_INVALID');
  }
  const accepted = new Set(scan.seen_ids);
  const items = new Map<string, string>();
  let invalid = raw - page.items.length, duplicates = 0;
  for (const item of page.items) {
    try {
      const url = canonicalWorkUrl({...item, platform});
      if (accepted.has(item.platformItemId) || items.has(item.platformItemId)) duplicates++;
      else items.set(item.platformItemId, url);
    } catch (error) {
      if (!(error instanceof WorldProviderError)) throw error;
      invalid++;
    }
  }
  return {items, invalid, raw, duplicates, cursor, hasMore:page.hasMore, cacheSelected:page.cacheSelected};
}

/** Worker. One network request outside both transactions. The queue never owns the cursor. */
export async function discoverWorldPage(pool: pg.Pool, key: string, provider: Omit<WorldProvider,'detail'>,
  signal?: AbortSignal): Promise<number> {
  signal?.throwIfAborted();
  // Health changes only the initial preference. Never wait on Redis with a PG row locked.
  let last:ReadonlySet<string>=new Set();
  try { last=await provider.prepareSearch?.(key) ?? last; }
  catch { /* Unknown health leaves the configured preference intact. */ }
  signal?.throwIfAborted();
  const lease = await claim(pool, key, provider, last);
  if (!lease) return 0;
  const {topic, token, scan, route} = lease;
  const timeout = AbortSignal.timeout(45_000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let page: Awaited<ReturnType<typeof listPage>>;
  try {
    page = await listPage(provider, topic, scan, deadline);
  } catch (error) {
    const code = deadline.aborted ? 'WORLD_PAGE_ABORTED' :
      error instanceof WorldProviderError && /^WORLD_[A-Z0-9_]{1,64}$/.test(error.code) ? error.code : 'WORLD_PAGE_FAILED';
    const retryAfter = error instanceof WorldProviderError ? error.retryAfterMs ?? 0 : 0;
    const {vendors,prior,cooling}=lease;
    if (vendors && scan.search && error instanceof WorldProviderError && error.code==='WORLD_ENDPOINT_DEFERRED') {
      const now=topic.now.getTime();
      const next=deferSearchVendor(prior,scan.search.vendor,now,retryAfter || 60_000);
      const choice=selectSearchVendor(vendors,next.search,now,cooling);
      await pool.query(`UPDATE world_sources SET lease_token=NULL, lease_until=NULL, scan_state=$3, next_run_at=$4
        WHERE source_key=$1 AND lease_token=$2 AND lease_until>clock_timestamp() AND enabled AND scan_state=$5`,
      [key,token,JSON.stringify(next),new Date(choice.retryAt??now),JSON.stringify(scan)]);
      return 0;
    }
    const failed: Scan = {...scan, attempts:scan.attempts+1, last_error_code:code};
    const active=scan.search;
    const switchable=active && vendors && !signal?.aborted && (timeout.aborted || canSwitchEndpoint(error));
    const replace=switchable && vendors.some(id=>id!==active.vendor && !active.failed.includes(id));
    if (replace) failed.search={...active,failed:[...active.failed,active.vendor]};
    const stop = failed.attempts >= 3 || (error instanceof WorldProviderError && error.blocked) ||
      (switchable && !replace && active.failed.length>0) ||
      scan.requests >= worldRequestLimit(topic.quota,failed.search?.failed.length);
    const next = stop ? interrupt(failed,topic.now,'failed',code) : failed;
    const delay = replace && !stop ? 0 : Math.max(Math.ceil(retryAfter/1000), 30 * 2 ** scan.attempts);
    await transaction(pool,async tx=>{
      const updated = await tx.query(`UPDATE world_sources SET lease_token=NULL, lease_until=NULL, scan_state=$3,
        next_run_at=GREATEST($4::timestamptz,clock_timestamp()+make_interval(secs=>$5))
        WHERE source_key=$1 AND lease_token=$2 AND lease_until>clock_timestamp() AND enabled AND scan_state=$6`,
      [key, token, JSON.stringify(next), stop ? nextWorldRun(topic.times,topic.now) : null, delay, JSON.stringify(scan)]);
      if (updated.rowCount && route && !signal?.aborted && (code.startsWith('WORLD_PROVIDER_') || code==='WORLD_PAGE_ABORTED')) {
        await recordFailure(tx,route,retryAfter || undefined);
      }
    });
    if (replace && !stop) return 0;
    throw new WorldProviderError(code);
  }

  const added = await transaction(pool, async tx => {
    // Configuration changes use this same lock. A disabled ancestor invalidates an in-flight page.
    await lockDictionary(tx);
    const [live] = await topics(tx, provider.platforms, key);
    if (!live || revision(live) !== scan.config_rev) return;
    const locked = await tx.query(`SELECT 1 FROM world_sources WHERE source_key=$1 AND enabled
      AND lease_token=$2 AND lease_until>clock_timestamp() AND scan_state=$3 FOR UPDATE`,
    [key, token, JSON.stringify(scan)]);
    if (!locked.rowCount) return;
    if (route) await tx.query('DELETE FROM world_provider_backoff WHERE route=$1 AND failed_at<=$2',[route,topic.now]);
    // All discovery writes share the dictionary lock. Lock existing works
    // before applying the quota so a withdrawn item never consumes a slot.
    const known = page.items.size ? (await tx.query<{platform_item_id:string; revoked_at:Date|null}>(`
      SELECT platform_item_id, revoked_at FROM world_ingest_items
      WHERE platform=$1 AND platform_item_id=ANY($2::text[]) ORDER BY platform_item_id FOR UPDATE`,
    [topic.platform, [...page.items.keys()]])).rows : [];
    const existing = new Set(known.map(row=>row.platform_item_id));
    for (const row of known) {
      if (row.revoked_at && page.items.delete(row.platform_item_id)) page.invalid++;
    }
    const remaining = topic.quota - scan.valid_count;
    const excess = Math.max(0, page.items.size - remaining);
    if (excess) for (const id of [...page.items.keys()].slice(remaining)) page.items.delete(id);
    const ids = [...page.items.keys()];
    const newIds = ids.filter(id=>!existing.has(id));
    if (page.items.size) {
      await tx.query(`
        INSERT INTO world_ingest_items(platform,platform_item_id,source_key,source_keys,source_url,last_seen_at)
        SELECT $1,id,$2,ARRAY[$2::text],url,now() FROM unnest($3::text[], $4::text[]) AS t(id,url) ORDER BY id
        ON CONFLICT (platform, platform_item_id) DO UPDATE
          SET last_seen_at=GREATEST(world_ingest_items.last_seen_at, EXCLUDED.last_seen_at),
              source_keys=CASE WHEN EXCLUDED.source_key=ANY(world_ingest_items.source_keys)
                THEN world_ingest_items.source_keys
                ELSE array_append(world_ingest_items.source_keys, EXCLUDED.source_key) END`,
      [topic.platform, key, ids, [...page.items.values()]]);
    }
    const valid = scan.valid_count + ids.length;
    const stagnant = ids.length ? 0 : scan.stagnant_pages+1;
    const reason = valid >= topic.quota ? 'quota' : !page.hasMore ? 'exhausted' :
      stagnant >= 2 ? 'no_progress' : scan.requests >= worldRequestLimit(topic.quota,scan.search?.failed.length) ? 'budget' : undefined;
    const next = {
      scan_id:scan.scan_id, config_rev:scan.config_rev, provider_rev:scan.provider_rev,
      claimed_minute:scan.claimed_minute, next_page:scan.next_page+1,
      pages_done:scan.pages_done+1, requests:scan.requests, attempts:0, stagnant_pages:stagnant,
      items_seen:scan.items_seen+page.raw, invalid_items:scan.invalid_items+page.invalid,
      duplicate_items:scan.duplicate_items+page.duplicates, excess_items:scan.excess_items+excess,
      valid_count:valid, new_count:scan.new_count+newIds.length,
      ...(reason ? {completed_at:live.now.toISOString(), stop_reason:reason} :
        {seen_ids:[...scan.seen_ids,...ids], cursor:page.cursor, search:scan.search}),
    };
    signal?.throwIfAborted();
    const committed = await tx.query(`UPDATE world_sources SET lease_token=NULL, lease_until=NULL,
      scan_state=$3, next_run_at=$4 WHERE source_key=$1 AND lease_token=$2 AND lease_until>clock_timestamp()`,
    [key, token, JSON.stringify(next), reason ? nextWorldRun(live.times, live.now) : live.now]);
    if (!committed.rowCount) throw new WorldProviderError('WORLD_SOURCE_LEASE_LOST');
    return newIds;
  });
  if (!added) return 0;
  // Release the dictionary lock before Redis I/O. A cache miss falls back to detail.
  if (page.items.size) await page.cacheSelected?.(added,[...page.items.keys()]);
  return page.items.size;
}
