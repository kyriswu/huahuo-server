import type pg from 'pg';
import { digest } from '../../lib/crypto.js';
import { platforms, type Platform } from '../collection-config/plan.js';
import { asrSettled, needsAudio, videoPlatforms } from './ledger.js';
import { worldAudioQueue, worldCollectionQueue, worldSearchQueues, type WorldQueue } from '../tasks/task-policy.js';
import { scheduledWorldSources } from './discovery.js';

export type WorldWake = {sourceKey:string} | {articleId:string};
export function wakeId(job:WorldWake) {
  return 'sourceKey' in job ? 'world-source-' + digest(job.sourceKey) : 'world-article-' + job.articleId;
}

const due = `i.due_at<=now() AND (i.lease_until IS NULL OR i.lease_until<=now())
  AND (i.revoked_at IS NULL OR i.next_action='revoke')`;
const enabledSource = `EXISTS (SELECT 1 FROM world_sources s
  WHERE s.enabled AND s.source_key=ANY(array_append(i.source_keys,i.source_key)))`;
const remotePages = 2, fetchThreshold = 100, articleLimit = 50;
type Publish = (jobs:WorldWake[], lane?:WorldQueue)=>Promise<void>;

// A full backlog or a slow provider consumes only its own platform's page budget.
async function searchBatches(pool:pg.Pool, sources:string[], publish:Publish) {
  if (!sources.length) return;
  const {rows} = await pool.query<{platform:Platform;waiting:number;active:number}>(`
    SELECT p.platform,
      (SELECT count(*)::int FROM (
        SELECT 1 FROM world_ingest_items i
        WHERE i.platform=p.platform AND i.next_action='fetch' AND ${due} AND ${enabledSource}
        LIMIT $2
      ) pending) waiting,
      (SELECT count(*)::int FROM world_sources WHERE platform=p.platform AND enabled AND lease_until>now()) active
    FROM unnest($1::text[]) p(platform)`,[platforms,fetchThreshold]);
  for (const {platform,waiting,active} of rows) {
    const slots = Math.min(remotePages,Math.ceil((fetchThreshold-waiting)/20))-active;
    if (slots<=0) continue;
    const keys = sources.filter(key=>key.startsWith(platform+':topic:')).slice(0,slots);
    if (keys.length) await publish(keys.map(sourceKey=>({sourceKey})),worldSearchQueues[platform]);
  }
}

export async function scheduleWorld(pool:pg.Pool, collect:boolean, publish:Publish, remote=false) {
  // Withdrawal and indexing must progress even when dictionary refresh is blocked.
  const maintenance = await pool.query<{article_id:string}>(`SELECT article_id FROM world_ingest_items i
    WHERE next_action IN ('revoke','index','repair') AND ${due}
    ORDER BY (next_action='revoke') DESC, due_at,article_id LIMIT $1`,[articleLimit]);
  if (maintenance.rows.length) await publish(maintenance.rows.map(row=>({articleId:row.article_id})));

  const sources = collect ? await scheduledWorldSources(pool,remote ? platforms.length*remotePages : 20) : [];
  if (remote) await searchBatches(pool,sources,publish);
  // Rank before LIMIT. When a second platform becomes ready it need not drain
  // another platform's entire backlog. Bound preparation separately from inference.
  const items = await pool.query<{article_id:string; audio:boolean}>(`
    WITH pending AS (
      SELECT i.article_id,i.platform,i.due_at,
        ($3 AND ${needsAudio}) AS audio
      FROM world_ingest_items i
      WHERE next_action IN ('fetch','waiting_asr','save','reconcile') AND ${due}
        AND (next_action<>'waiting_asr' OR (${asrSettled}))
        AND (next_action NOT IN ('fetch','waiting_asr') OR ($1 AND ${enabledSource}))
    ), ranked AS (
      SELECT *, row_number() OVER (PARTITION BY platform,audio ORDER BY due_at,article_id) AS turn FROM pending
    )
    SELECT article_id,audio FROM ranked
    WHERE NOT audio OR turn<=4
    ORDER BY turn,due_at,article_id LIMIT $2`,
  [collect,articleLimit-maintenance.rows.length,remote,videoPlatforms]);
  const jobs=(audio:boolean)=>items.rows.filter(r=>r.audio===audio).map(r=>({articleId:r.article_id}));
  const detail:WorldWake[]=jobs(false);
  if (!remote) for (const sourceKey of sources) detail.push({sourceKey});
  if (detail.length) await publish(detail,remote ? worldCollectionQueue : undefined);
  const audio=jobs(true);
  if (audio.length) await publish(audio,worldAudioQueue);
}
