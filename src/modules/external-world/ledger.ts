import { randomUUID } from 'node:crypto';
import { currentApplicationMetrics, observeTaskMetrics } from '../../plugins/metrics.js';
import type pg from 'pg';
import { transaction } from '../identity/store.js';
import type { Platform } from '../collection-config/plan.js';
import type { WorldArticle } from '../../integrations/search-index/world.js';
import { ensure, maxArticleId, validId } from './material.js';
import { WorldProviderError } from './provider.js';

export type SavePlan = {stage:'save'; head: WorldArticle; expected: string | null; hashes: string[]; switching?:boolean};
export type IndexPlan = {stage:'index'; input:string; spec:string; previous:number; build:number; first:number; count:number; switching?:boolean};
export type CleanupPlan = {stage:'cleanup'; previous:number; current:number};
export type Plan = SavePlan | IndexPlan | CleanupPlan;
type Action = 'fetch'|'save'|'index'|'idle'|'reconcile'|'repair'|'blocked'|'revoke';
type Event = 'article_collected'|'content_ready'|'withdrawn';
interface Item {
  article_id:string;
  platform:Platform;
  providers?:unknown;
  platform_item_id:string;
  source_url:string;
  first_seen_at:Date;
  last_seen_at:Date;
  next_action: Action;
  lease_token:string;
  attempts:number;
  input_hash:string|null;
  revoked_at:Date|null;
  pending_plan: Plan|{remote_rounds:number;stage?:never}|null;
}

export async function claim(pool: pg.Pool, id: number) {
  ensure(validId(id,maxArticleId));
  const result = await pool.query<Item>(`UPDATE world_ingest_items SET
    pending_plan=NULLIF(pending_plan-'world_ack','{}'::jsonb),
    lease_token=$2, lease_until=clock_timestamp()+interval '90 seconds'
    WHERE article_id=$1 AND due_at<=now() AND next_action NOT IN ('idle','blocked')
      AND (lease_until IS NULL OR lease_until<=now())
      AND (next_action='revoke' OR revoked_at IS NULL)
      AND (next_action<>'fetch' OR EXISTS (SELECT 1 FROM world_sources s
        WHERE s.enabled AND (s.source_key=world_ingest_items.source_key OR s.source_key=ANY(world_ingest_items.source_keys))))
    RETURNING *, (SELECT c.platforms->world_ingest_items.platform->'providers'
                    FROM collection_config c WHERE c.singleton) AS providers`,[id,randomUUID()]);
  const row = result.rows[0];
  return row && new Lease(pool, row);
}

export async function reserve(tx: pg.PoolClient, key:'block'|'chunk'|'change'|'build', count: number) {
  ensure(validId(count));
  const result = await tx.query<{first:string}>(`UPDATE world_counters SET last_value=last_value+$2
    WHERE counter_key=$1 RETURNING last_value-$2+1 AS first`, [key,count]);
  const first = Number(result.rows[0]?.first);
  ensure(validId(first) && validId(first+count-1));
  return first;
}

export class Lease {
  readonly id: number;
  private readonly controller = new AbortController();
  private remoteStarted = false;
  readonly signal = this.controller.signal;
  constructor(readonly pool:pg.Pool, readonly item:Item) { this.id = Number(item.article_id); }

  // Debit before any paid work. Independent of failure backoff: an expired lease
  // or a crash after a successful HTTP request also uses one acquisition round.
  async beginRemoteRound() {
    if (this.remoteStarted) return;
    this.signal.throwIfAborted();
    const result = await this.pool.query(`UPDATE world_ingest_items SET
        pending_plan=jsonb_set(coalesce(pending_plan,'{}'::jsonb),'{remote_rounds}',
          to_jsonb(coalesce((pending_plan->>'remote_rounds')::integer,0)+1))
      WHERE article_id=$1 AND lease_token=$2 AND lease_until>clock_timestamp() AND revoked_at IS NULL
        AND coalesce((pending_plan->>'remote_rounds')::integer,0)<5`,[this.id,this.item.lease_token]);
    if (!result.rowCount) {
      await this.renew();
      throw new WorldProviderError('WORLD_REMOTE_ROUND_LIMIT',true);
    }
    this.remoteStarted = true;
  }

  async renew() {
    const result = await this.pool.query(`UPDATE world_ingest_items
      SET lease_until=clock_timestamp()+interval '90 seconds'
      WHERE article_id=$1 AND lease_token=$2 AND lease_until>clock_timestamp()
        AND (revoked_at IS NULL OR next_action='revoke')`, [this.id,this.item.lease_token]);
    if (!result.rowCount) throw new Error('WORLD_LEASE_LOST');
  }

  async run(fn:()=>Promise<void>) {
    let pulse:Promise<void>|undefined;
    const timer = setInterval(()=>{
      if (pulse || this.signal.aborted) return;
      pulse = this.renew().catch(()=>this.controller.abort(new Error('WORLD_LEASE_LOST')))
        .finally(()=>{pulse=undefined;});
    },25_000);
    timer.unref();
    try { await fn(); }
    finally { clearInterval(timer); await pulse; }
  }

  private async check(tx:pg.PoolClient) {
    this.signal.throwIfAborted();
    const result = await tx.query(`SELECT article_id FROM world_ingest_items
      WHERE article_id=$1 AND lease_token=$2 AND lease_until>clock_timestamp()
        AND (revoked_at IS NULL OR next_action='revoke') FOR UPDATE`, [this.id,this.item.lease_token]);
    if (!result.rowCount) throw new Error('WORLD_LEASE_LOST');
  }

  async prepare<T extends SavePlan|IndexPlan>(fn:(tx:pg.PoolClient)=>Promise<T>):Promise<T> {
    return transaction(this.pool, async tx => {
      await this.check(tx);
      const plan = await fn(tx);
      await tx.query(`UPDATE world_ingest_items SET pending_plan=$2::jsonb ||
        CASE WHEN pending_plan ? 'remote_rounds' THEN jsonb_build_object('remote_rounds',pending_plan->'remote_rounds')
          ELSE '{}'::jsonb END,next_action=$3 WHERE article_id=$1`,
        [this.id,plan,plan.stage]);
      return plan;
    });
  }

  // A session lock spans directory I/O only. No PG transaction waits for Manticore.
  async serialized(fn:(client:pg.PoolClient)=>Promise<void>) {
    const client = await this.pool.connect();
    let discard = false;
    const lost = () => { discard = true; };
    client.on('error', lost);
    try {
      const key = 'world.head.' + this.id;
      const locked = await client.query<{held:boolean}>('SELECT pg_try_advisory_lock(hashtextextended($1,0)) AS held',[key]);
      if (!locked.rows[0]?.held) throw new Error('WORLD_HEAD_BUSY');
      try {
        await this.check(client);
        await fn(client);
        if (discard) throw new Error('WORLD_LOCK_LOST');
      } finally {
        await client.query('SELECT pg_advisory_unlock(hashtextextended($1,0))',[key]).catch(() => { discard=true; });
      }
    } finally { client.off('error',lost); client.release(discard); }
  }

  async finish(action:Action, hash:string|null, events:Event[]=[], delayMs=0, plan:Plan|null=null) {
    const added = await transaction(this.pool, async tx => {
      await this.check(tx);
      let missing:Event[]=[];
      if (events.length) {
        const prior = await tx.query<{event_kind:Event}>('SELECT event_kind FROM world_changes WHERE article_id=$1',[this.id]);
        missing = events.filter(event=>!prior.rows.some(row=>row.event_kind===event));
        if (missing.length) {
          // The counter row remains locked until both the events and the next action commit.
          let cursor = await reserve(tx,'change',missing.length);
          for (const kind of missing) await tx.query(`INSERT INTO world_changes(cursor_id,article_id,event_kind,input_hash)
            VALUES ($1,$2,$3,$4)`,[cursor++,this.id,kind,hash]);
        }
      }
      await tx.query(`UPDATE world_ingest_items SET next_action=$2,input_hash=$3,pending_plan=$4,
        attempts=0,last_error_code=NULL,lease_token=NULL,lease_until=NULL,
        due_at=clock_timestamp()+$5*interval '1 millisecond' WHERE article_id=$1`,[this.id,action,hash,plan,delayMs]);
      return missing;
    });
    observeTaskMetrics(currentApplicationMetrics(),metrics=>{
      for (const event of added) metrics.recordWorldChange?.(this.item.platform,event);
    });
  }

  async fail(code:string, blocked:boolean, retryAfterMs=0) {
    const waiting = code==='WORLD_ASR_WAITING';
    const delay = waiting ? 10 : Math.max(Math.min(86400,Math.ceil(retryAfterMs/1000)), Math.min(3600, 10 * 2 ** Math.min(this.item.attempts,9)));
    await this.pool.query(`UPDATE world_ingest_items SET last_error_code=$3,attempts=attempts+$6,
      pending_plan=NULLIF(pending_plan-'world_ack','{}'::jsonb),
      next_action=CASE WHEN next_action='revoke' THEN 'revoke'
        WHEN $4 OR ($3='WORLD_HEAD_UNCONFIRMED' AND attempts>=9) THEN 'blocked'
        WHEN pending_plan ? 'stage' THEN 'reconcile' ELSE next_action END,
      due_at=clock_timestamp()+$5*interval '1 second',lease_token=NULL,lease_until=NULL
      WHERE article_id=$1 AND lease_token=$2 AND lease_until>clock_timestamp()`,
      [this.id,this.item.lease_token,code,blocked,delay,waiting || code==='WORLD_SOURCE_PAUSED' || code==='WORLD_PROVIDER_NOT_CONFIGURED' ? 0:1]);
  }
}

export async function requestWithdrawal(pool:pg.Pool, articleId:number) {
  ensure(validId(articleId,maxArticleId));
  const result = await pool.query(`UPDATE world_ingest_items SET revoked_at=now(),next_action='revoke',
    due_at=now(),lease_token=NULL,lease_until=NULL,attempts=0
    WHERE article_id=$1 AND revoked_at IS NULL`, [articleId]);
  return result.rowCount === 1;
}

export async function requestRebuild(pool:pg.Pool, articleId:number) {
  ensure(validId(articleId,maxArticleId));
  const result = await pool.query(`UPDATE world_ingest_items SET next_action='index',due_at=now()
    WHERE article_id=$1 AND revoked_at IS NULL AND next_action='idle' AND input_hash IS NOT NULL
      AND EXISTS (SELECT 1 FROM world_changes WHERE article_id=$1 AND event_kind='content_ready')
      AND lease_token IS NULL AND pending_plan IS NULL`,[articleId]);
  return result.rowCount === 1;
}

export async function worldChanges(pool:pg.Pool | pg.PoolClient, after:string, limit=100) {
  ensure(/^(0|[1-9]\d{0,15})$/.test(after) && Number.isSafeInteger(Number(after)) && validId(limit,500));
  const changes = await pool.query<{cursor_id:string; article_id:string; event_kind:Event; input_hash:string|null}>(
    'SELECT cursor_id,article_id,event_kind,input_hash FROM world_changes WHERE cursor_id>$1 ORDER BY cursor_id LIMIT $2',
    [after,limit]);
  return changes.rows;
}
