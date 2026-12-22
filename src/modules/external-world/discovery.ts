import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { digest } from '../../lib/crypto.js';
import type { Platform } from '../collection-config/plan.js';
import { transaction } from '../identity/store.js';
import { lockDictionary } from '../system-tags/service.js';
import { canonicalWorkUrl, WorldProviderError, type WorldProvider } from './provider.js';

interface Topic {
  source_key: string;
  platform: Platform;
  providers?:unknown;
  tagId: string;
  path: string[];
  quota: number;
  times: number[];
  now: Date;
}

interface Scan {
  config_rev: string;
  provider_rev?: string;
  scan_id: string;
  next_page: number;
  pages_done: number;
  requests: number;
  cursor?: string;
  seen_ids?: string[];
  items_seen: number;
  valid_count: number;
  new_count: number;
  invalid_items: number;
  duplicate_items: number;
  excess_items: number;
  stagnant_pages: number;
  attempts: number;
  stop_reason?: 'quota'|'exhausted'|'no_progress'|'budget'|'source_changed'|'failed';
  completed_at?: string;
  interrupted_at?: string;
  last_error_code?: string;
}

const maxPageSize = 50;
const revision = (t: Topic) => digest(JSON.stringify([t.platform, t.tagId, t.path, t.quota, t.times]));

// Most restricted search pages yield about 5–10 works. Allow two extra
// requests for overlap and failures, including attempts lost to worker crashes.
export function worldRequestLimit(quota: number) {
  return Math.min(200, Math.ceil(quota / 5) + 2);
}

function interrupt(scan: Scan, now: Date, reason: 'source_changed'|'budget'|'failed', code: string): Scan {
  return {...scan, cursor:undefined, seen_ids:undefined, stop_reason:reason,
    interrupted_at:now.toISOString(), last_error_code:code};
}

// daily_minutes is a Beijing wall clock schedule, independent of the container timezone.
export function nextWorldRun(times: number[], now: Date, includeCurrent = false): Date {
  const minute = Math.floor(now.getTime() / 60_000);
  const local = (minute + 480) % 1440;
  const waits = times.map(t => (t - local + 1440) % 1440 || (includeCurrent ? 0 : 1440));
  return new Date((minute + Math.min(...waits)) * 60_000);
}

const enabledTopics = `
    SELECT t.platform || ':topic:' || t.tag_id::text AS source_key,
           t.platform, t.tag_id AS "tagId", ARRAY[r.name,p.name,l.name] AS path,
           COALESCE(t.item_count, (c.platforms->t.platform->>'default_count')::integer) AS quota,
           c.platforms->t.platform->'providers' AS providers, c.daily_minutes AS times, statement_timestamp() AS now
      FROM collection_config c CROSS JOIN collection_topics t
      JOIN system_tags l ON l.id=t.tag_id AND l.enabled
      JOIN system_tags p ON p.id=l.parent_id AND p.enabled
      JOIN system_tags r ON r.id=p.parent_id AND r.enabled AND r.parent_id IS NULL
     WHERE c.singleton AND c.enabled AND (c.platforms->t.platform->>'enabled')::boolean`;

async function topics(tx: pg.PoolClient, supported: readonly Platform[], key?: string) {
  return (await tx.query<Topic>(`SELECT * FROM (${enabledTopics}) t
    WHERE t.platform=ANY($1::text[]) AND ($2::text IS NULL OR t.source_key=$2)`, [supported, key])).rows;
}

/** A pause takes effect before the scheduler refreshes its source projection. */
export async function mayFetchWorldDetail(pool: pg.Pool, articleId: number, token?:string): Promise<boolean> {
  if (!Number.isSafeInteger(articleId) || articleId < 1) return false;
  const result = await pool.query<{allowed: boolean}>(`
    SELECT EXISTS (
      SELECT 1 FROM world_ingest_items i
      JOIN world_sources s ON s.enabled AND s.platform=i.platform
        AND (s.source_key=i.source_key OR s.source_key=ANY(i.source_keys))
      JOIN (${enabledTopics}) t ON t.platform=s.platform AND t.source_key=s.source_key
      WHERE i.article_id=$1 AND i.revoked_at IS NULL
        AND ($2::uuid IS NULL OR (i.lease_token=$2 AND i.lease_until>clock_timestamp()))
    ) AS allowed`, [articleId,token ?? null]);
  return result.rows[0]?.allowed === true;
}

/** Scheduler projection. Retain inactive rows because ingest records refer to their first source. */
export async function syncWorldSources(pool: pg.Pool, supported: readonly Platform[], limit = 100): Promise<string[]> {
  return transaction(pool, async tx => {
    await lockDictionary(tx);
    const desired = (await topics(tx, supported)).map(t => ({
      key:t.source_key, platform:t.platform, rev:revision(t), due:nextWorldRun(t.times, t.now, true),
    }));
    await tx.query(`UPDATE world_sources SET enabled=false, lease_token=NULL, lease_until=NULL
      WHERE enabled AND source_key LIKE '%:topic:%' AND NOT (source_key=ANY($1::text[]))`,
    [desired.map(t => t.key)]);
    if (!desired.length) return [];
    await tx.query(`
      INSERT INTO world_sources(source_key, platform, enabled, scan_state, next_run_at)
      SELECT d.key, d.platform, true, jsonb_build_object('config_rev', d.rev), d.due
        FROM jsonb_to_recordset($1::jsonb) AS d(key text, platform text, rev text, due timestamptz)
        LEFT JOIN world_sources s ON s.source_key=d.key
       WHERE s.enabled IS NOT TRUE OR s.scan_state->>'config_rev' IS DISTINCT FROM d.rev
      ON CONFLICT (source_key) DO UPDATE SET enabled=true, scan_state=EXCLUDED.scan_state,
        next_run_at=EXCLUDED.next_run_at, lease_token=NULL, lease_until=NULL`, [JSON.stringify(desired)]);
    // Finish an open search session before starting the next batch of keywords.
    const result = await tx.query<{source_key: string}>(`
      SELECT source_key FROM world_sources WHERE enabled AND next_run_at<=now()
        AND (lease_until IS NULL OR lease_until<=now()) AND source_key=ANY($1::text[])
        ORDER BY (scan_state ? 'cursor') DESC, next_run_at, source_key LIMIT $2`, [desired.map(t => t.key), limit]);
    return result.rows.map(row => row.source_key);
  });
}

async function claim(pool: pg.Pool, key: string, provider: WorldProvider) {
  return transaction(pool, async tx => {
    const row = (await tx.query<{scan_state: Scan; platform: Platform}>(`
      SELECT scan_state, platform FROM world_sources
       WHERE source_key=$1 AND enabled AND next_run_at<=now() AND (lease_until IS NULL OR lease_until<=now())
       FOR UPDATE SKIP LOCKED`, [key])).rows[0];
    if (!row) return;
    const [topic] = await topics(tx, provider.platforms, key);
    if (!topic || row.platform !== topic.platform || row.scan_state.config_rev !== revision(topic)) return;
    const previous = row.scan_state;
    const resume = previous.scan_id && !previous.completed_at && !previous.interrupted_at;
    // Never resume an opaque cursor against a different provider or a new file.
    const providerRev = provider.searchRevision?.(topic.platform,topic.providers) ?? provider.revision;
    const changed = previous.provider_rev !== providerRev || !Array.isArray(previous.seen_ids);
    if (resume && ((changed && previous.pages_done > 0) || previous.requests >= worldRequestLimit(topic.quota))) {
      const stopped = changed ? interrupt(previous,topic.now,'source_changed','WORLD_SOURCE_CHANGED')
        : interrupt(previous,topic.now,'budget','WORLD_REQUEST_LIMIT');
      await tx.query(`UPDATE world_sources SET lease_token=NULL, lease_until=NULL, scan_state=$2, next_run_at=$3
        WHERE source_key=$1`, [key, JSON.stringify(stopped), nextWorldRun(topic.times,topic.now)]);
      return;
    }
    const token = randomUUID();
    const scan: Scan = resume && !changed ? {...previous, requests:previous.requests+1} : {
      scan_id:randomUUID(), config_rev:revision(topic), next_page:1, pages_done:0, items_seen:0, invalid_items:0,
      // A first-page retry may switch from an unavailable file or an older adapter.
      // Preserve the round's budget even when no page has committed yet.
      attempts:resume ? previous.attempts : 0,
      provider_rev:providerRev, seen_ids:[], valid_count:0, new_count:0, duplicate_items:0,
      excess_items:0, stagnant_pages:0, requests:resume ? (previous.requests ?? 0)+1 : 1,
    };
    await tx.query(`UPDATE world_sources SET lease_token=$2, lease_until=clock_timestamp()+interval '60 seconds',
      scan_state=$3 WHERE source_key=$1`, [key, token, JSON.stringify(scan)]);
    return {topic, token, scan};
  });
}

async function listPage(provider: WorldProvider, topic: Topic, scan: Scan, signal: AbortSignal) {
  const {platform, path, tagId} = topic;
  const limit = Math.min(maxPageSize, topic.quota - scan.valid_count);
  const page = await provider.list({platform, path, tagId, limit, page:scan.next_page, offset:scan.items_seen,
    cursor:scan.cursor}, signal, topic.providers);
  signal.throwIfAborted();
  if (!page || !Array.isArray(page.items) || typeof page.hasMore !== 'boolean') {
    throw new WorldProviderError('WORLD_PAGE_INVALID');
  }
  // Providers may return a fixed-size page regardless of the remaining quota.
  const raw = page.rawCount ?? page.items.length;
  const cursor = page.cursor;
  if (!Number.isSafeInteger(raw) || raw < page.items.length || raw > 100 ||
      (cursor !== undefined && (typeof cursor !== 'string' || !cursor || Buffer.byteLength(cursor)>4096 ||
        /[\p{Cc}\p{Surrogate}]|:\/\//u.test(cursor)))) throw new WorldProviderError('WORLD_PAGE_INVALID');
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
  return {items, invalid, raw, duplicates, cursor, hasMore:page.hasMore};
}

/** Worker. One network request outside both transactions. The queue never owns the cursor. */
export async function discoverWorldPage(pool: pg.Pool, key: string, provider: WorldProvider,
  signal?: AbortSignal): Promise<number> {
  signal?.throwIfAborted();
  const lease = await claim(pool, key, provider);
  if (!lease) return 0;
  const {topic, token, scan} = lease;
  const timeout = AbortSignal.timeout(45_000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let page: Awaited<ReturnType<typeof listPage>>;
  try {
    page = await listPage(provider, topic, scan, deadline);
  } catch (error) {
    const code = deadline.aborted ? 'WORLD_PAGE_ABORTED' :
      error instanceof WorldProviderError && /^WORLD_[A-Z0-9_]{1,64}$/.test(error.code) ? error.code : 'WORLD_PAGE_FAILED';
    const failed: Scan = {...scan, attempts:scan.attempts+1, last_error_code:code};
    const stop = failed.attempts >= 3 || (error instanceof WorldProviderError && error.blocked) ||
      scan.requests >= worldRequestLimit(topic.quota);
    const next = stop ? interrupt(failed,topic.now,'failed',code) : failed;
    const retryAfter = error instanceof WorldProviderError ? error.retryAfterMs ?? 0 : 0;
    const delay = Math.max(Math.ceil(retryAfter/1000), 30 * 2 ** scan.attempts);
    await pool.query(`UPDATE world_sources SET lease_token=NULL, lease_until=NULL, scan_state=$3,
      next_run_at=GREATEST($4::timestamptz,clock_timestamp()+make_interval(secs=>$5))
      WHERE source_key=$1 AND lease_token=$2 AND lease_until>clock_timestamp() AND enabled AND scan_state=$6`,
    [key, token, JSON.stringify(next), stop ? nextWorldRun(topic.times,topic.now) : null, delay, JSON.stringify(scan)]);
    throw new WorldProviderError(code);
  }

  return transaction(pool, async tx => {
    // Configuration changes use this same lock. A disabled ancestor invalidates an in-flight page.
    await lockDictionary(tx);
    const [live] = await topics(tx, provider.platforms, key);
    if (!live || revision(live) !== scan.config_rev) return 0;
    const locked = await tx.query(`SELECT 1 FROM world_sources WHERE source_key=$1 AND enabled
      AND lease_token=$2 AND lease_until>clock_timestamp() AND scan_state=$3 FOR UPDATE`,
    [key, token, JSON.stringify(scan)]);
    if (!locked.rowCount) return 0;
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
      stagnant >= 2 ? 'no_progress' : scan.requests >= worldRequestLimit(topic.quota) ? 'budget' : undefined;
    const next: Scan = {
      scan_id:scan.scan_id, config_rev:scan.config_rev, provider_rev:scan.provider_rev, next_page:scan.next_page+1,
      pages_done:scan.pages_done+1, requests:scan.requests, attempts:0, stagnant_pages:stagnant,
      items_seen:scan.items_seen+page.raw, invalid_items:scan.invalid_items+page.invalid,
      duplicate_items:scan.duplicate_items+page.duplicates, excess_items:scan.excess_items+excess,
      valid_count:valid, new_count:scan.new_count+ids.filter(id=>!existing.has(id)).length,
      ...(reason ? {completed_at:live.now.toISOString(), stop_reason:reason} :
        {seen_ids:[...scan.seen_ids!,...ids], cursor:page.cursor}),
    };
    signal?.throwIfAborted();
    const committed = await tx.query(`UPDATE world_sources SET lease_token=NULL, lease_until=NULL,
      scan_state=$3, next_run_at=$4 WHERE source_key=$1 AND lease_token=$2 AND lease_until>clock_timestamp()`,
    [key, token, JSON.stringify(next), reason ? nextWorldRun(live.times, live.now) : live.now]);
    if (!committed.rowCount) throw new WorldProviderError('WORLD_SOURCE_LEASE_LOST');
    return page.items.size;
  });
}
