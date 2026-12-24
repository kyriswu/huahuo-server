import type pg from 'pg';
import { digest } from '../../lib/crypto.js';
import { platforms } from '../collection-config/plan.js';
import { syncWorldSources } from './discovery.js';

export type WorldWake = {sourceKey:string} | {articleId:string};
export function wakeId(job:WorldWake) {
  return 'sourceKey' in job ? 'world-source-' + digest(job.sourceKey) : 'world-article-' + job.articleId;
}

const due = `i.due_at<=now() AND (i.lease_until IS NULL OR i.lease_until<=now())
  AND (i.revoked_at IS NULL OR i.next_action='revoke')`;
const enabledSource = `EXISTS (SELECT 1 FROM world_sources s
  WHERE s.enabled AND s.source_key=ANY(array_append(i.source_keys,i.source_key)))`;
const remotePages = 2, fetchThreshold = 100, articleLimit = 50;

// Keep expiring playback URLs close to consumption. Re-check the projected
// sources first so disabling a topic also releases its share of the backlog.
async function remoteCapacity(pool:pg.Pool) {
  const {rows} = await pool.query<{waiting:number;active:number}>(`SELECT
    (SELECT count(*)::integer FROM (
      SELECT 1 FROM world_ingest_items i
       WHERE i.next_action='fetch' AND ${due} AND ${enabledSource} LIMIT $1
    ) pending) AS waiting,
    (SELECT count(*)::integer FROM world_sources WHERE enabled AND lease_until>now()) AS active`,
  [fetchThreshold]);
  const {waiting,active} = rows[0]!;
  // Most pages return at most 20 works. This is admission control, not a hard queue size.
  return Math.max(0, Math.min(remotePages,Math.ceil((fetchThreshold-waiting)/20))-active);
}

export async function scheduleWorld(pool:pg.Pool, collect:boolean,
  publish:(jobs:WorldWake[],collection:boolean)=>Promise<void>, remote=false) {
  // Withdrawal and indexing must be dispatched even if the topic projection
  // times out waiting for a dictionary writer. Both queues share one article budget.
  const maintenance = await pool.query<{article_id:string}>(`SELECT article_id FROM world_ingest_items i
    WHERE next_action IN ('revoke','index','repair') AND ${due}
    ORDER BY (next_action='revoke') DESC, due_at,article_id LIMIT $1`,[articleLimit]);
  if (maintenance.rows.length) await publish(maintenance.rows.map(row=>({articleId:row.article_id})),false);

  let sources = collect ? await syncWorldSources(pool,platforms,remote ? remotePages : 20) : [];
  if (remote && sources.length) sources = sources.slice(0,await remoteCapacity(pool));
  const items = await pool.query<{article_id:string}>(`SELECT article_id FROM world_ingest_items i
    WHERE next_action IN ('fetch','save','reconcile') AND ${due}
      AND (next_action<>'fetch' OR ($1 AND ${enabledSource}))
    ORDER BY due_at,article_id LIMIT $2`,[collect,articleLimit-maintenance.rows.length]);
  const jobs:WorldWake[] = items.rows.map(row=>({articleId:row.article_id}));
  for (const sourceKey of sources) jobs.push({sourceKey});
  if (jobs.length) await publish(jobs,remote);
}
