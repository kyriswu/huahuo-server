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
const remotePages = 2, fetchThreshold = 100;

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
  // Existing save/index/revoke work can finish with the feed offline.
  let sources = collect ? await syncWorldSources(pool,platforms,remote ? remotePages : 20) : [];
  if (remote && sources.length) sources = sources.slice(0,await remoteCapacity(pool));
  const items = await pool.query<{article_id:string;slow:boolean}>(`SELECT article_id,
      next_action IN ('fetch','save','reconcile') AS slow FROM world_ingest_items i
    WHERE next_action NOT IN ('idle','blocked') AND ${due}
      AND (next_action<>'fetch' OR ($1 AND ${enabledSource}))
    ORDER BY (next_action='revoke') DESC, slow, due_at,article_id LIMIT 50`,[collect]);
  const maintenance:WorldWake[] = [], collection:WorldWake[] = [];
  for (const {article_id,slow} of items.rows) {
    (remote && slow ? collection : maintenance).push({articleId:article_id});
  }
  for (const sourceKey of sources) (remote ? collection : maintenance).push({sourceKey});
  if (maintenance.length) await publish(maintenance,false);
  if (collection.length) await publish(collection,true);
}
