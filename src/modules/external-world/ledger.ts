import { randomUUID } from 'node:crypto';
import { currentApplicationMetrics, observeTaskMetrics } from '../../plugins/metrics.js';
import type pg from 'pg';
import { transaction } from '../identity/store.js';
import { platforms, type Platform } from '../collection-config/plan.js';
import { providerOptions } from '../collection-config/providers.js';
import { maxRemoteRounds, type Action, type CleanupPlan, type IndexPlan, type SavePlan } from './ingest-plan.js';
import { ensure, maxArticleId, validId } from './material.js';
import { WorldProviderError, type WorldMaterial } from './provider.js';

type Event = 'article_collected'|'content_ready'|'withdrawn';
// A retry, a publication and a withdrawal have different legal receipts.
// In particular, only a completed rebuild can schedule retirement.
type Completion =
  | [action:'idle',hash:string]
  | [action:'idle',hash:string,events:['article_collected']]
  | [action:'fetch',hash:string,events:['article_collected'],delayMs:number]
  | [action:'index'|'idle',hash:string,events:['article_collected','content_ready']]
  | [action:'blocked',hash:string|null,events:['withdrawn']]
  | [action:'reconcile',hash:string,events:[],delayMs:number,plan:CleanupPlan];
interface Item {
  asr_material?: { material:WorldMaterial; mediaHash:string } | null;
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
  pending_plan: unknown;
}

export type ItemStage = 'maintenance' | 'detail' | 'audio';
export const worldObjectKey = (id:string) => 'world-asr/'+id+'.wav';
export const videoPlatforms = platforms.filter(p=>providerOptions(p).videoOnly);
// Scheduling and claim must agree even when an old wake-up arrives after
// handoff. Recovery first checks the stored blocks and needs audio only on a miss.
export const needsAudio = `(i.asr_required OR (i.next_action='fetch' AND i.platform=ANY($4::text[])))`;

// A missed completion notification is recoverable from the part/task links alone.
export const asrSettled = `EXISTS (SELECT 1 FROM world_asr_parts p WHERE p.article_id=i.article_id)
  AND NOT EXISTS (SELECT 1 FROM world_asr_parts p LEFT JOIN tasks t ON t.id=p.task_id
    WHERE p.article_id=i.article_id AND (t.id IS NULL OR t.state NOT IN ('succeeded','failed','cancelled')))`;

export async function claim(pool: pg.Pool, id: number, stage?: ItemStage) {
  ensure(validId(id,maxArticleId));
  const result = await pool.query<Item>(`UPDATE world_ingest_items i SET
    pending_plan=NULLIF(pending_plan-'world_ack','{}'::jsonb),
    lease_token=$2, lease_until=clock_timestamp()+interval '90 seconds'
    WHERE article_id=$1 AND due_at<=now() AND next_action NOT IN ('idle','blocked')
      AND (lease_until IS NULL OR lease_until<=now())
      AND ($3::text IS NULL OR $3=CASE
        WHEN i.next_action IN ('index','repair','revoke') THEN 'maintenance'
        WHEN ${needsAudio} THEN 'audio' ELSE 'detail' END)
      AND (next_action='revoke' OR revoked_at IS NULL)
      AND (next_action<>'waiting_asr' OR (${asrSettled}))
      AND (next_action NOT IN ('fetch','waiting_asr') OR EXISTS (SELECT 1 FROM world_sources s
        WHERE s.enabled AND (s.source_key=i.source_key OR s.source_key=ANY(i.source_keys))))
    RETURNING *, COALESCE((SELECT "values"->('collectionProvider.' || i.platform) FROM runtime_configuration WHERE singleton),
                    (SELECT c.platforms->i.platform->'providers' FROM collection_config c WHERE c.singleton)) AS providers`,[id,randomUUID(),stage,videoPlatforms]);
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
  heartbeatClient?:pg.PoolClient;
  private remoteStart?:Promise<void>;
  private remoteRound = 0;
  readonly signal = this.controller.signal;
  constructor(readonly pool:pg.Pool, readonly item:Item) { this.id = Number(item.article_id); }

  // Debit before any paid work. Independent of failure backoff: an expired lease
  // or a crash after a successful HTTP request also uses one acquisition round.
  get remoteBudgetSpent() { return this.remoteRound===maxRemoteRounds; }

  beginRemoteRound() {
    return this.remoteStart ??= this.debitRound();
  }

  private async debitRound() {
    this.signal.throwIfAborted();
    const result = await this.pool.query<{round:number}>(`UPDATE world_ingest_items SET
        pending_plan=jsonb_set(coalesce(pending_plan,'{}'::jsonb),'{remote_rounds}',
          to_jsonb(coalesce((pending_plan->>'remote_rounds')::integer,0)+1))
      WHERE article_id=$1 AND lease_token=$2 AND lease_until>clock_timestamp() AND revoked_at IS NULL
        AND coalesce((pending_plan->>'remote_rounds')::integer,0)<$3
      RETURNING (pending_plan->>'remote_rounds')::integer AS round`,[this.id,this.item.lease_token,maxRemoteRounds]);
    if (!result.rowCount) {
      await this.renew();
      throw new WorldProviderError('WORLD_REMOTE_ROUND_LIMIT',true);
    }
    this.remoteRound = result.rows[0]!.round;
  }

  // The mixed-feed worker may learn that a work is video only after a
  // billable lookup. Release the lease but preserve its debit and any save plan.
  async deferAudio() {
    const result=await this.pool.query(`UPDATE world_ingest_items SET asr_required=true,
      due_at=clock_timestamp(), lease_token=NULL,lease_until=NULL
      WHERE article_id=$1 AND lease_token=$2 AND lease_until>clock_timestamp() AND revoked_at IS NULL`,
    [this.id,this.item.lease_token]);
    if (!result.rowCount) throw new Error('WORLD_LEASE_LOST');
  }

  async renew() {
    const result = await (this.heartbeatClient ?? this.pool).query(`UPDATE world_ingest_items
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

  async check(tx:pg.PoolClient) {
    this.signal.throwIfAborted();
    const result = await tx.query(`SELECT article_id FROM world_ingest_items
      WHERE article_id=$1 AND lease_token=$2 AND lease_until>clock_timestamp()
        AND (revoked_at IS NULL OR next_action='revoke') FOR UPDATE`, [this.id,this.item.lease_token]);
    if (!result.rowCount) throw new Error('WORLD_LEASE_LOST');
  }

  async handoff(tx:pg.PoolClient) {
    await tx.query(`UPDATE world_ingest_items SET next_action='waiting_asr',asr_required=false,
      lease_token=NULL,lease_until=NULL,due_at=now(),attempts=0,last_error_code=NULL
      WHERE article_id=$1`,[this.id]);
  }

  async prepare<T extends SavePlan|IndexPlan>(fn:(tx:pg.PoolClient)=>Promise<T>):Promise<T> {
    return transaction(this.pool, async tx => {
      await this.check(tx);
      const plan = await fn(tx);
      await tx.query(`UPDATE world_ingest_items SET pending_plan=$2::jsonb ||
        CASE WHEN pending_plan ? 'remote_rounds' THEN jsonb_build_object('remote_rounds',pending_plan->'remote_rounds')
          ELSE '{}'::jsonb END,next_action=$3,asr_required=false WHERE article_id=$1`,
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

  async finish(...completion:Completion) {
    const [action,hash,events=[],delayMs=0,plan=null]=completion;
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
        attempts=0,last_error_code=NULL,lease_token=NULL,lease_until=NULL,asr_required=false,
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
