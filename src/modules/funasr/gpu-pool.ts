import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';
import type { FunAsrCompute, FunComputeStatus } from '../../integrations/funasr-compute/index.js';
import { transaction } from '../identity/store.js';
import type { ComputeStatusCache } from '../processing-nodes/compute-status.js';
import { wakeExternalTaskTx } from '../tasks/external-continuation.js';
import { enqueueIntent, type TaskRow } from '../tasks/model.js';
import { gpuShortAudioSeconds, gpuShortTargetSeconds, gpuWorkSeconds, needsExtraGpu, type GpuWaitingJob } from './gpu-schedule.js';

interface GpuAllocation {
  id: string;
  state: 'active' | 'releasing';
  created_at: Date;
  gpu_url: string | null;
  gpu_slots: number | null;
  gpu_expires_at: Date | null;
  gpu_ready_at: Date | null;
  gpu_best_effort: boolean | null;
  gpu_idle_since: Date | null;
}
interface AssignedJob {
  allocation_id: string;
  gpu_audio_seconds: number | null;
  gpu_accepted_at: Date | null;
}

const tickLock = 'funasr-acs-pool-collection';
const failureBackoffMs = 60_000;
const standbyScanMs = 60_000;
const dispatchWindow = 128;
const deliveryAllowanceSeconds = 60;

export function gpuWaitingQuery(range: 'any' | 'aged' | 'short' | 'other', waitMs: number, limit: number) {
  const threshold = `now()-interval '${gpuShortTargetSeconds} seconds'`;
  const recent = `AND j.gpu_enqueued_at>${threshold}`;
  const filter = {
    any: '', aged: `AND j.gpu_enqueued_at<=${threshold}`,
    short: `${recent} AND j.gpu_audio_seconds<=${gpuShortAudioSeconds}`,
    other: `${recent} AND (j.gpu_audio_seconds>${gpuShortAudioSeconds} OR j.gpu_audio_seconds IS NULL)`,
  }[range];
  return { text: `SELECT t.id AS task_id,t.created_at,j.gpu_enqueued_at,j.gpu_audio_seconds
      FROM funasr_jobs j JOIN tasks t ON t.id=j.task_id WHERE j.gpu_waiting_at<=now()
        AND j.allocation_id IS NULL AND j.ack_pool_key IS NULL AND j.finished_at IS NULL
        AND t.state='queued' AND t.external_state='none' AND t.cancel_requested_at IS NULL
        AND coalesce(j.gpu_recovered_at,t.created_at)+$1*interval '1 millisecond'>now()
        ${filter}
      ORDER BY j.gpu_enqueued_at,j.task_id LIMIT $2`, values: [waitMs, limit] };
}

export class AcsFunAsrPool {
  private standbyUntil = 0;
  private demandVersion = 0;
  private lastDemandToken?: string | null;

  constructor(private readonly pool: pg.Pool, private readonly compute: FunAsrCompute,
    private readonly options: { maxPods: number; idleMs: number; waitMs: number; taskTimeoutMs: number; ackFallback: boolean },
    private readonly logger?: FastifyBaseLogger,
    private readonly cache?: Pick<ComputeStatusCache, 'readGpuDemand' | 'publishGpuDemand'>) {}

  async unavailable(client: Pick<pg.Pool, 'query'>) {
    const { rows: [result] } = await client.query<{ unavailable: boolean }>(`SELECT
      EXISTS(SELECT 1 FROM funasr_allocations WHERE provider='acs' AND gpu_retry_at>now())
      AND NOT EXISTS (SELECT 1 FROM funasr_allocations WHERE provider='acs' AND state='active')
      AS unavailable`);
    return result!.unavailable;
  }

  async reserved(id: string, url: string) {
    const { rowCount } = await this.pool.query(`SELECT 1 FROM funasr_allocations
      WHERE id=$1 AND provider='acs' AND state='active' AND gpu_url=$2 AND gpu_slots>0`, [id, url]);
    return rowCount === 1;
  }

  wake() {
    this.demandVersion++;
    this.standbyUntil = 0;
    void this.cache?.publishGpuDemand(randomUUID());
  }

  async collect(signal?: AbortSignal) {
    if (signal?.aborted) return;
    if (Date.now() < this.standbyUntil) {
      const token = await this.cache?.readGpuDemand();
      const now = Date.now();
      if (now < this.standbyUntil && (token === undefined || token === this.lastDemandToken)) return;
      this.lastDemandToken = token;
    }
    const demandAtStart = this.demandVersion;
    const leader = await this.pool.connect();
    let acquired = false, discard = true;
    const disconnected = () => { discard = true; };
    leader.on('error', disconnected);
    try {
      const { rows: [lock] } = await leader.query<{ acquired: boolean }>(
        'SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS acquired', [tickLock]);
      discard = false;
      acquired = lock!.acquired;
      if (!acquired || signal?.aborted) return;
      const { rows } = await leader.query<GpuAllocation>(`SELECT id,state,created_at,gpu_url,gpu_slots,gpu_expires_at,
        gpu_ready_at,gpu_best_effort,gpu_idle_since FROM funasr_allocations
        WHERE provider='acs' AND state<>'released'`);
      const needed = (await this.waiting(leader, true)).length > 0;
      if (!rows.length && !needed) {
        if (demandAtStart === this.demandVersion) {
          this.standbyUntil = Date.now() + standbyScanMs;
        }
        return;
      }
      const observed = await Promise.all(rows.map(async row => {
        try {
          if (row.state === 'releasing') {
            await this.drain(row, leader);
            return null;
          }
          return await this.observe(row, leader, needed, signal);
        } catch {
          this.logger?.warn({ allocationId: row.id }, 'FunASR GPU observation deferred');
          return null;
        }
      }));
      if (!discard && !signal?.aborted) {
        // Always dispatch from the observations made in this pass. An API error
        // cannot leave a cached endpoint eligible for a fresh submission.
        await this.dispatch(observed.flatMap(row => row ? [row] : []));
      }
    } finally {
      if (acquired && !discard) {
        try {
          const { rows: [result] } = await leader.query<{ unlocked: boolean }>(
            'SELECT pg_advisory_unlock(hashtextextended($1, 0)) AS unlocked', [tickLock]);
          discard = !result!.unlocked;
        } catch { discard = true; }
      }
      leader.off('error', disconnected);
      leader.release(discard);
    }
  }

  private async observe(row: GpuAllocation, client: pg.PoolClient, needed: boolean, signal?: AbortSignal) {
    // Keep a started allocation alive while callers wait without a binding.
    if (!needed && !row.gpu_url && (await this.assigned(client, row.id)).length === 0) {
      await this.retire(client, row.id);
      return null;
    }
    const status = await this.compute.status(row.id, signal).catch(error => {
      if (error instanceof Error && error.message === 'FUNASR_COMPUTE_CONFIGURATION_CHANGED') return { state: 'failed' } as const;
      throw error;
    });
    if (status.state === 'missing' && !row.gpu_url) {
      // A committed intent can survive a Worker stopping before its first cloud call.
      signal?.throwIfAborted();
      await this.compute.start(row.id);
      return null;
    }
    if (status.state === 'failed' || status.state === 'missing' || status.state === 'releasing') {
      await this.retire(client, row.id, !row.gpu_url);
      return null;
    }
    if (status.state !== 'ready') {
      if (row.gpu_ready_at && Date.now() - row.gpu_ready_at.getTime() >= failureBackoffMs) {
        await this.retire(client, row.id, true);
        return null;
      }
      await client.query('UPDATE funasr_allocations SET gpu_slots=NULL WHERE id=$1 AND gpu_slots IS NOT NULL', [row.id]);
      return null;
    }
    return this.recordReady(client, row, status);
  }

  private async recordReady(client: pg.PoolClient, row: GpuAllocation, status: Extract<FunComputeStatus, {state:'ready'}>) {
    const slots = Math.min(status.slots ?? 1, 64);
    const expires = status.expiresAt ?? null;
    const bestEffort = status.bestEffort ?? false;
    // Heartbeat health at a lower rate than the dispatch loop. Write actual
    // capacity or endpoint changes immediately.
    if (row.gpu_url === status.baseUrl && row.gpu_slots === slots &&
        row.gpu_expires_at?.getTime() === expires?.getTime() && row.gpu_best_effort === bestEffort &&
        row.gpu_ready_at && Date.now() - row.gpu_ready_at.getTime() < 15_000) return row;
    const { rows: [ready] } = await client.query<GpuAllocation>(`UPDATE funasr_allocations
      SET gpu_url=$2,gpu_slots=$3,gpu_expires_at=$4,gpu_best_effort=$5,gpu_ready_at=now()
      WHERE id=$1 AND state='active' RETURNING *`,
    [row.id, status.baseUrl, slots, expires, bestEffort]);
    return ready ?? null;
  }

  private async retire(client: Pick<pg.Pool, 'query'>, id: string, retry = false) {
    await client.query(`UPDATE funasr_allocations SET state='releasing',gpu_slots=NULL,
      gpu_retry_at=CASE WHEN $2 THEN now()+$3*interval '1 millisecond' ELSE gpu_retry_at END
      WHERE id=$1 AND state='active'`, [id, retry, failureBackoffMs]);
  }

  private async drain(row: GpuAllocation, client: pg.PoolClient) {
    if ((await this.assigned(client, row.id)).length !== 0) {
      if (!await this.compute.selectedPodGone?.(row.id)) return;
      await transaction(this.pool, async tx => {
        const { rows } = await tx.query<TaskRow>(`SELECT t.* FROM tasks t JOIN funasr_jobs j ON j.task_id=t.id
          WHERE j.allocation_id=$1 AND j.event_id IS NULL AND j.finished_at IS NULL
          AND t.state IN ('waiting_external','reconciling','cancel_requested')
          AND t.available_at>now()
          AND (t.lease_until IS NULL OR t.lease_until<now()) FOR UPDATE OF t SKIP LOCKED`, [row.id]);
        for (const task of rows) {
          await tx.query('UPDATE funasr_jobs SET poll_at=now() WHERE task_id=$1 AND poll_at IS NOT NULL', [task.id]);
          await wakeExternalTaskTx(tx, task);
        }
      });
      return;
    }
    if (await this.compute.release(row.id) === 'released') {
      await client.query("UPDATE funasr_allocations SET state='released' WHERE id=$1 AND state='releasing'", [row.id]);
    }
  }

  private async assigned(client: Pick<pg.Pool, 'query'>, id: string) {
    const { rows } = await client.query<AssignedJob>(`SELECT allocation_id,gpu_audio_seconds,gpu_accepted_at
      FROM funasr_jobs WHERE allocation_id=$1 AND finished_at IS NULL`, [id]);
    return rows;
  }

  private async waiting(client: Pick<pg.Pool, 'query'>, existenceOnly = false) {
    const query = async (range: Parameters<typeof gpuWaitingQuery>[0], limit: number) =>
      (await client.query<GpuWaitingJob>(gpuWaitingQuery(range, this.options.waitMs, limit))).rows;
    if (existenceOnly) return query('any', 1);
    // Three disjoint index ranges. Once a higher priority range fills the window,
    // we avoid visiting lower priority work and never lock the entire window.
    const ordered: GpuWaitingJob[] = [];
    for (const range of ['aged', 'short', 'other'] as const) {
      if (ordered.length === dispatchWindow) break;
      ordered.push(...await query(range, dispatchWindow - ordered.length));
    }
    return ordered;
  }

  private async dispatch(observed: GpuAllocation[]) {
    await transaction(this.pool, async tx => {
      const { rows: [totals] } = await tx.query<{ count: number; active: boolean; starting: boolean; cooling: boolean }>(`SELECT
        count(*)::int AS count,
        coalesce(bool_or(state='active'),false) AS active,
        coalesce(bool_or(state='active' AND gpu_url IS NULL),false) AS starting,
        EXISTS(SELECT 1 FROM funasr_allocations WHERE provider='acs' AND gpu_retry_at>now()) AS cooling
        FROM funasr_allocations WHERE provider='acs' AND state<>'released'`);
      const waiting = await this.waiting(tx);
      const now = Date.now();
      const pods = await Promise.all(observed.map(async row => ({
        row,
        busy: await this.assigned(tx, row.id),
      })));
      // Pack work into a busy Pod first. Keep a BestEffort Pod when both are idle.
      pods.sort((a, b) => b.busy.length - a.busy.length || Number(b.row.gpu_best_effort) - Number(a.row.gpu_best_effort));
      const remaining: GpuWaitingJob[] = [];
      for (const job of waiting) {
        const work = gpuWorkSeconds(job.gpu_audio_seconds);
        const target = pods.find(({ row, busy }) => busy.length < row.gpu_slots! &&
          (!row.gpu_expires_at || row.gpu_expires_at.getTime() > now + (work + deliveryAllowanceSeconds) * 1000));
        const fallback = this.options.ackFallback && totals!.cooling && !totals!.active;
        if (!target && !fallback) { remaining.push(job); continue; }
        const current = await tx.query(`SELECT 1 FROM tasks t JOIN funasr_jobs j ON j.task_id=t.id
          WHERE t.id=$1 AND t.state='queued' AND t.external_state='none' AND t.cancel_requested_at IS NULL
          AND j.gpu_waiting_at<=now() AND j.allocation_id IS NULL AND j.ack_pool_key IS NULL
          AND j.finished_at IS NULL FOR UPDATE OF t,j SKIP LOCKED`, [job.task_id]);
        if (!current.rowCount) continue;
        if (!target) {
          // The task executor rechecks pool failure and the pinned ACK configuration.
          const woken = await tx.query('UPDATE tasks SET available_at=now() WHERE id=$1 AND available_at>now()', [job.task_id]);
          if (woken.rowCount) await enqueueIntent(tx, job.task_id);
          continue;
        }
        const { row } = target;
        const admitted = await tx.query(`UPDATE funasr_jobs SET allocation_id=$2,base_url=$3,
          deadline_at=now()+$4*interval '1 millisecond',gpu_waiting_at=NULL
          WHERE task_id=$1 AND EXISTS (SELECT 1 FROM funasr_allocations WHERE id=$2 AND state='active' FOR SHARE)`,
        [job.task_id, row.id, row.gpu_url, this.options.taskTimeoutMs]);
        if (!admitted.rowCount) { remaining.push(job); continue; }
        target.busy.push({ allocation_id: row.id, gpu_audio_seconds: job.gpu_audio_seconds, gpu_accepted_at: null });
        await tx.query('UPDATE tasks SET available_at=now() WHERE id=$1', [job.task_id]);
        await enqueueIntent(tx, job.task_id);
      }
      const slots = pods.flatMap(({ row, busy }) => {
        const estimates = busy.map(job => gpuWorkSeconds(job.gpu_audio_seconds)
          - (job.gpu_accepted_at ? (now - job.gpu_accepted_at.getTime()) / 1000 : 0));
        if (estimates.length > row.gpu_slots!) estimates.sort((a,b) => b - a);
        return Array.from({ length: row.gpu_slots! }, (_, i) => estimates[i] ?? Infinity);
      });
      const canStart = remaining.length && totals!.count < this.options.maxPods && !totals!.starting && !totals!.cooling;
      const extraHelps = pods.length > 0 && needsExtraGpu(remaining, slots.map(s => s === Infinity ? 0 : s <= 0 ? 30 : s),
        slots.every(s => s <= 0), now);
      if (canStart && (!totals!.active || extraHelps)) {
        await tx.query("INSERT INTO funasr_allocations(id,provider) VALUES($1,'acs')", [randomUUID()]);
        this.logger?.info({ currentPods: totals!.count, waiting: remaining.length }, 'FunASR GPU allocation requested');
      }
      for (const { row, busy } of pods) {
        if (busy.length) {
          if (row.gpu_idle_since) await tx.query('UPDATE funasr_allocations SET gpu_idle_since=NULL WHERE id=$1', [row.id]);
        } else if (!row.gpu_idle_since) {
          await tx.query('UPDATE funasr_allocations SET gpu_idle_since=now() WHERE id=$1', [row.id]);
        } else if (now - row.gpu_idle_since.getTime() >= this.options.idleMs) {
          await this.retire(tx, row.id);
        }
      }
    });
  }
}
