import type pg from 'pg';
import type { Platform } from '../collection-config/plan.js';

type Db = Pick<pg.PoolClient,'query'>;

// Both manual and automatic searches respect the same per-vendor cooldown.
export function searchRoute(platform:Platform,vendor:string) {
  return 'world-v2:'+platform+':'+vendor;
}

export async function searchCooldowns(db:Db,platform:Platform,vendors:string[]) {
  const names=new Map(vendors.map(v=>[searchRoute(platform,v),v]));
  const {rows}=await db.query<{route:string;retry_at:Date}>(`SELECT route,retry_at FROM world_provider_backoff
    WHERE route=ANY($1::text[]) AND retry_at>clock_timestamp()`,[[...names.keys()]]);
  return new Map(rows.map(row=>[names.get(row.route)!,row.retry_at.getTime()]));
}

// Use the DB clock across workers. A blocked route never consumes an article
// attempt or a search-page budget. Switching search vendors changes the key.
export async function coolingDown(db:Db,route:string) {
  const {rows}=await db.query(`SELECT 1 AS cooling FROM world_provider_backoff
    WHERE route=$1 AND retry_at>clock_timestamp()`,[route]);
  return rows[0]?.cooling===1;
}

export async function recordFailure(db:Db,route:string,delayMs?:number) {
  const delay=delayMs===undefined ? 0 : Math.max(1,Math.min(86400,Math.ceil(delayMs/1000)));
  // An explicit refusal applies immediately. Otherwise trip after three
  // consecutive failures, then allow a probe after a two-minute pause.
  await db.query(`INSERT INTO world_provider_backoff AS b(route,failures,retry_at,failed_at)
    VALUES ($1,1,clock_timestamp()+make_interval(secs=>$2),clock_timestamp())
    ON CONFLICT (route) DO UPDATE SET
      failures=CASE WHEN b.failed_at<now()-interval '10 minutes' THEN 1 ELSE least(b.failures+1,3) END,
      failed_at=excluded.failed_at,
      retry_at=greatest(b.retry_at,excluded.retry_at,
        CASE WHEN b.route<>'asr' AND b.failures>=2 AND b.failed_at>=now()-interval '10 minutes'
          THEN now()+interval '2 minutes' END)`,[route,delay]);
}
