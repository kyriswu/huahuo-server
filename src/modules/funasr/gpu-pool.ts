import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';
import type { FunAsrCompute, FunComputeStatus } from '../../integrations/funasr-compute/index.js';
import type { AckCpuComputeConfig } from '../../integrations/funasr-compute/config.js';
import type { AcsFunAsrOptions, AcsGpuCandidate, FunAsrDevice } from '../../integrations/funasr-compute/types.js';
import type { ComputeStatusCache } from '../processing-nodes/compute-status.js';
import { lock } from '../identity/store.js';
import { enabledWorldSource } from '../external-world/discovery.js';
import { wakeExternalTaskTx } from '../tasks/external-continuation.js';
import { assignedJobs, yieldWorldReservation, type AssignedJob } from './allocations.js';
import { enqueueIntent, type TaskRow } from '../tasks/model.js';
import { asrWorkSeconds, deliveryAllowanceSeconds, gpuShortAudioSeconds, gpuShortTargetSeconds, needsExtraCompute, tianlaiFallbacks, type WaitingAsrJob } from './gpu-schedule.js';
import type { FunAsrNodePoolStore } from './node-pool-store.js';
import type { FunAsrJob } from './store.js';
import { tianlaiUrl, tianlaiTimeoutMs } from '../../integrations/funasr/tianlai.js';

interface GpuAllocation {
  id: string;
  state: 'active' | 'releasing';
  world_only: boolean;
  gpu_url: string | null;
  gpu_slots: number | null;
  gpu_expires_at: Date | null;
  gpu_ready_at: Date | null;
  gpu_best_effort: boolean | null;
  compute_device: FunAsrDevice | null;
  pod_ready_at: Date | null;
  pod_ended_at: Date | null;
  gpu_idle_since: Date | null;
}
type ReadyAllocation = { row: GpuAllocation; device: FunAsrDevice; candidate?: AcsGpuCandidate };
type Endpoint = { candidate?: AcsGpuCandidate; device: FunAsrDevice; baseUrl: string; slots: number; busy: AssignedJob[]; bestEffort: boolean }
  & ({ allocation: GpuAllocation; ackKey?: never } | { ackKey: string; allocation?: never });
type AckCapacity = { store: FunAsrNodePoolStore; settings: AckCpuComputeConfig };

const tickLock = 'funasr-acs-pool-collection';
const failureBackoffMs = 60_000;
const standbyScanMs = 60_000;
const dispatchWindow = 128;
/** Recovered GPU work gets a fresh window. Video work starts waiting when its audio is ready. */
export const gpuWaitStartSql = 'coalesce(j.gpu_recovered_at,j.chat_audio_ready_at,t.created_at)';
export function gpuWaitStartedAt(job:Pick<FunAsrJob,'gpu_recovered_at'|'chat_audio_ready_at'>|undefined,createdAt:Date) {
  return job?.gpu_recovered_at??job?.chat_audio_ready_at??createdAt;
}
export const acsRetryPendingSql = "EXISTS(SELECT 1 FROM funasr_allocations WHERE provider='acs' AND gpu_retry_at>now())";
export const acsWaitingJobsSql = `FROM funasr_jobs j JOIN tasks t ON t.id=j.task_id WHERE j.gpu_waiting_at<=now()
  AND j.allocation_id IS NULL AND j.ack_pool_key IS NULL AND j.finished_at IS NULL
  AND t.state='queued' AND t.external_state='none' AND t.cancel_requested_at IS NULL`;

export function gpuWaitingQuery(range: 'any' | 'aged' | 'short' | 'other' | 'recovered', waitMs: number, limit: number) {
  const threshold = `now()-interval '${gpuShortTargetSeconds} seconds'`;
  const recent = `AND j.gpu_enqueued_at>${threshold}`;
  const filter = {
    any: '', aged: `AND j.gpu_enqueued_at<=${threshold}`,
    short: `${recent} AND j.gpu_audio_seconds<=${gpuShortAudioSeconds}`,
    other: `${recent} AND (j.gpu_audio_seconds>${gpuShortAudioSeconds} OR j.gpu_audio_seconds IS NULL)`,
    recovered: 'AND j.gpu_recovered_at IS NOT NULL',
  }[range];
  return { text: `SELECT t.id AS task_id,t.created_at,j.gpu_enqueued_at,j.gpu_audio_seconds,j.gpu_recovered_at,
        (j.upload_attempts=0 AND j.prior_upload_attempts=0 AND j.gpu_recovered_at IS NULL
          AND j.tianlai_error_code IS NULL) AS tianlai_eligible
      ${acsWaitingJobsSql}
        AND t.user_id IS NOT NULL AND j.world_article_id IS NULL AND ${gpuWaitStartSql}+$1*interval '1 millisecond'>now()
        ${filter}
      ORDER BY j.gpu_enqueued_at,j.task_id LIMIT $2`, values: [waitMs, limit] };
}

// A P0 job can become runnable during the health check or between admissions.
const personalEligible = `t.user_id IS NOT NULL AND j.world_article_id IS NULL AND ${gpuWaitStartSql}+$2*interval '1 millisecond'>clock_timestamp()`;
const worldEligible = `j.world_article_id IS NOT NULL AND EXISTS (
  SELECT 1 FROM world_ingest_items i JOIN world_asr_parts p USING(article_id)
  WHERE i.article_id=j.world_article_id AND p.task_id=j.task_id AND p.object_id=j.resource_id
    AND i.next_action='waiting_asr' AND i.revoked_at IS NULL AND ${enabledWorldSource})`;

function worldWaitingQuery(limit: number, maxWaitMs?: number) {
  return { text: `SELECT t.id AS task_id,t.created_at,j.gpu_enqueued_at,j.gpu_audio_seconds,j.gpu_recovered_at,true AS world
    ${acsWaitingJobsSql} AND ${worldEligible}
    ${maxWaitMs===undefined ? '' : "AND j.gpu_enqueued_at<=now()-$2*interval '1 millisecond'"}
    ORDER BY j.gpu_enqueued_at,j.task_id LIMIT $1`, values: maxWaitMs===undefined ? [limit] : [limit,maxWaitMs] };
}

export class AcsFunAsrPool {
  private standbyUntil = 0;
  private demandVersion = 0;
  private lastDemandToken?: string | null;

  constructor(private readonly pool: pg.Pool, private readonly compute: FunAsrCompute,
    private readonly options: { inventory?: AcsFunAsrOptions; maxPods: number; idleMs: number; waitMs: number;
      taskTimeoutMs: number; worldMaxWaitMs?: number; fixed?: boolean; ack?: AckCapacity; tianlai?: boolean },
    private readonly logger?: FastifyBaseLogger,
    private readonly cache?: Pick<ComputeStatusCache, 'readGpuDemand' | 'publishGpuDemand'>) {}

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

  async collect(signal?: AbortSignal): Promise<'follower' | 'standby' | 'active' | void> {
    if (signal?.aborted) return;
    if (Date.now() < this.standbyUntil) {
      const token = await this.cache?.readGpuDemand();
      const now = Date.now();
      if (now < this.standbyUntil && (token === undefined || token === this.lastDemandToken)) return 'standby';
      this.lastDemandToken = token;
    }
    // A Redis demand hint received from another replica must also end standby.
    this.standbyUntil = 0;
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
      if (!acquired) return 'follower';
      if (signal?.aborted) return;
      if (this.options.fixed) {
        await this.collectFixed(leader,signal);
        return 'active';
      }
      const { rows } = await leader.query<GpuAllocation>(`SELECT id,state,gpu_url,gpu_slots,gpu_expires_at,world_only,
        gpu_ready_at,gpu_best_effort,compute_device,pod_ready_at,pod_ended_at,gpu_idle_since FROM funasr_allocations
        WHERE provider='acs' AND state<>'released'`);
      const needed = (await this.waiting(leader, true)).length > 0 ||
        (await this.worldWaiting(leader,true)).length > 0;
      if (!rows.length && !needed) {
        if (demandAtStart === this.demandVersion) {
          this.standbyUntil = Date.now() + standbyScanMs;
          return 'standby';
        }
        return 'active';
      }
      const lost: string[] = [];
      const observed = await Promise.all(rows.map(async row => {
        try {
          if (row.state === 'releasing') {
            if (await this.drain(row, leader, signal)) lost.push(row.id);
            return null;
          }
          return await this.observe(row, leader, needed, signal);
        } catch {
          if (!signal?.aborted) this.logger?.warn({ allocationId: row.id }, 'FunASR ACS observation deferred');
          return null;
        }
      }));
      if (!discard && !signal?.aborted && (needed || lost.length || observed.some(Boolean))) {
        // Use the locked connection. Closing it on error also rolls back a partial transaction.
        discard = true;
        await leader.query('BEGIN');
        if (lost.length) await this.wakeLostJobs(leader, lost);
        await this.dispatch(leader, observed.flatMap(row => row ? [row] : []));
        await leader.query('COMMIT');
        discard = false;
      }
      return 'active';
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

  // Fixed services are externally managed. Reuse the existing fixed allocation
  // lock and require a real GPU capacity observation before lending slots.
  private async collectFixed(client:pg.PoolClient, signal?:AbortSignal) {
    if (!(await this.worldWaiting(client,false,1)).length) return;
    const id = randomUUID();
    const status = await this.compute.status(id,signal);
    if (status.state!=='ready' || status.device==='cpu' || !status.slots) return;
    await client.query('BEGIN');
    try {
      await lock(client,'funasr-allocations:fixed');
      const {rows:[pending]} = await client.query(`SELECT 1 FROM funasr_jobs j JOIN tasks t ON t.id=j.task_id
        WHERE j.world_article_id IS NULL AND j.finished_at IS NULL AND j.allocation_id IS NULL
          AND t.state IN ('queued','running') AND t.cancel_requested_at IS NULL LIMIT 1`);
      if (!pending) {
        const {rows:[row]} = await client.query<GpuAllocation>(`INSERT INTO funasr_allocations(id,provider,gpu_url,gpu_slots,compute_device)
          VALUES ($1,'fixed',$2,$3,'cuda:0')
          ON CONFLICT(provider) WHERE provider='fixed' AND state='active'
          DO UPDATE SET gpu_url=$2,gpu_slots=$3,compute_device='cuda:0' RETURNING *`,[id,status.baseUrl,status.slots]);
        await this.dispatch(client,[{row:row!,device:'cuda:0'}]);
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  }

  private async observe(row: GpuAllocation, client: pg.PoolClient, needed: boolean, signal?: AbortSignal) {
    // Keep a started allocation alive while callers wait without a binding.
    if (!needed && !row.gpu_url && (await assignedJobs(client, [row.id])).length === 0) {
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
      const recovered = await client.query(gpuWaitingQuery('recovered', this.options.waitMs, 1));
      await this.compute.start(row.id, signal, { preferDefault: recovered.rows.length > 0,
        ...(row.world_only && {gpuOnly:true}) });
      return null;
    }
    if (status.state === 'failed' || status.state === 'missing' || status.state === 'releasing') {
      await this.retire(client, row.id, !row.gpu_url, Boolean(row.gpu_url));
      return null;
    }
    if (status.state !== 'ready') {
      if (row.gpu_ready_at && Date.now() - row.gpu_ready_at.getTime() >= failureBackoffMs) {
        await this.retire(client, row.id, true, true);
        return null;
      }
      await client.query('UPDATE funasr_allocations SET gpu_slots=NULL WHERE id=$1 AND gpu_slots IS NOT NULL', [row.id]);
      return null;
    }
    return this.recordReady(client, row, status);
  }

  private async recordReady(client: pg.PoolClient, row: GpuAllocation,
    status: Extract<FunComputeStatus, {state:'ready'}>): Promise<ReadyAllocation | null> {
    const slots = Math.min(status.slots ?? 1, 64);
    const expires = status.expiresAt ?? null;
    const bestEffort = status.bestEffort ?? false;
    const device = status.device ?? 'cuda:0';
    // Heartbeat health at a lower rate than the dispatch loop. Write actual
    // capacity or endpoint changes immediately.
    if (row.gpu_url === status.baseUrl && row.gpu_slots === slots &&
        row.gpu_expires_at?.getTime() === expires?.getTime() && row.gpu_best_effort === bestEffort && row.compute_device === device &&
        (row.pod_ready_at || !status.startup) && row.gpu_ready_at && Date.now() - row.gpu_ready_at.getTime() < 15_000)
      return { row, device, candidate: status.candidate };
    const { rows: [ready] } = await client.query<GpuAllocation>(`UPDATE funasr_allocations
      SET gpu_url=$2,gpu_slots=$3,gpu_expires_at=$4,gpu_best_effort=$5,compute_device=$6,gpu_ready_at=now(),
        pod_started_at=coalesce(pod_started_at,$7),container_started_at=coalesce(container_started_at,$8),
        pod_ready_at=coalesce(pod_ready_at,$9),pod_name=coalesce(pod_name,$10)
      WHERE id=$1 AND state='active' RETURNING *`,
    [row.id, status.baseUrl, slots, expires, bestEffort, device,
      status.startup?.startedAt ?? null,status.startup?.containerStartedAt ?? null,
      status.startup?.readyAt ?? null,status.startup?.podName ?? null]);
    return ready ? { row: ready, device, candidate: status.candidate } : null;
  }

  private async retire(client: Pick<pg.Pool, 'query'>, id: string, retry = false, abnormal = false) {
    await client.query(`UPDATE funasr_allocations SET state='releasing',gpu_slots=NULL,
      gpu_retry_at=CASE WHEN $2 THEN now()+$3*interval '1 millisecond' ELSE gpu_retry_at END,
      pod_end_reason=CASE WHEN $4 THEN 'abnormal' ELSE pod_end_reason END
      WHERE id=$1 AND state='active'`, [id, retry, failureBackoffMs, abnormal]);
  }

  private async drain(row: GpuAllocation, client: pg.PoolClient, signal?: AbortSignal) {
    if ((await assignedJobs(client, [row.id])).length !== 0) {
      const gone = await this.compute.selectedPodGone?.(row.id, signal);
      if (gone && row.pod_ready_at && !row.pod_ended_at) {
        await client.query(`UPDATE funasr_allocations SET pod_ended_at=clock_timestamp(),pod_end_reason='abnormal'
          WHERE id=$1 AND pod_ended_at IS NULL`,[row.id]);
      }
      return gone;
    }
    if (await this.compute.release(row.id, signal) === 'released') {
      await client.query(`UPDATE funasr_allocations SET state='released',
        pod_ended_at=coalesce(pod_ended_at,clock_timestamp()),pod_end_reason=coalesce(pod_end_reason,'released')
        WHERE id=$1 AND state='releasing'`, [row.id]);
    }
  }

  private async wakeLostJobs(tx: pg.PoolClient, lost: string[]) {
    const { rows } = await tx.query<TaskRow>(`SELECT t.* FROM tasks t JOIN funasr_jobs j ON j.task_id=t.id
      WHERE j.allocation_id=ANY($1::uuid[]) AND j.event_id IS NULL AND j.finished_at IS NULL
      AND t.state IN ('waiting_external','reconciling','cancel_requested') AND t.available_at>now()
      AND (t.lease_until IS NULL OR t.lease_until<now()) FOR UPDATE OF t SKIP LOCKED`, [lost]);
    for (const task of rows) {
      await tx.query('UPDATE funasr_jobs SET poll_at=now() WHERE task_id=$1 AND poll_at IS NOT NULL', [task.id]);
      await wakeExternalTaskTx(tx, task);
    }
  }

  private async waiting(client: Pick<pg.Pool, 'query'>, existenceOnly = false) {
    const query = async (range: Parameters<typeof gpuWaitingQuery>[0], limit: number) =>
      (await client.query<WaitingAsrJob>(gpuWaitingQuery(range, this.options.waitMs, limit))).rows;
    if (existenceOnly) return query('any', 1);
    // Three disjoint index ranges. Once a higher priority range fills the window,
    // we avoid visiting lower priority work and never lock the entire window.
    const ordered: WaitingAsrJob[] = [];
    for (const range of ['aged', 'short', 'other'] as const) {
      if (ordered.length === dispatchWindow) break;
      ordered.push(...await query(range, dispatchWindow - ordered.length));
    }
    return ordered;
  }

  private async worldWaiting(client:pg.PoolClient, overdueOnly=false, limit=dispatchWindow) {
    if (this.options.worldMaxWaitMs===undefined) return [];
    return (await client.query<WaitingAsrJob>(worldWaitingQuery(overdueOnly ? 1 : limit,
      overdueOnly ? this.options.worldMaxWaitMs : undefined))).rows;
  }

  private async ackEndpoint(tx: pg.PoolClient): Promise<Endpoint | null> {
    const ack = this.options.ack;
    if (!ack || !await ack.store.tryLockTransaction(tx)) return null;
    const state = await ack.store.read(tx);
    if (!state.readyAt || state.maxConcurrency === null || state.desiredOperation !== null) return null;
    const { rows: busy } = await tx.query<AssignedJob>(`SELECT gpu_audio_seconds,gpu_accepted_at
      FROM funasr_jobs WHERE ack_pool_key=$1 AND base_url IS NOT NULL AND finished_at IS NULL`, [ack.store.key]);
    const slots = Math.min(state.maxConcurrency, ack.settings.submissionConcurrency ?? 64);
    return { device: 'cpu', baseUrl: ack.settings.baseUrl, slots, busy, bestEffort: false, ackKey: ack.store.key };
  }

  private async dispatch(tx: pg.PoolClient, observed: ReadyAllocation[]) {
    const now = Date.now();
    // A job may have arrived during the health probes. Recheck before retiring a warm slot.
    const idleExpired = (row: GpuAllocation) => row.gpu_idle_since && now - row.gpu_idle_since.getTime() >= this.options.idleMs;
    const waiting = this.options.fixed ? [] : await this.waiting(tx);
    const assigned = await assignedJobs(tx, observed.map(({ row }) => row.id));
    const endpoints: Endpoint[] = observed.map(({ row, device, candidate }) => ({
      allocation: row, device, candidate, baseUrl: row.gpu_url!, slots: row.gpu_slots!,
      busy: assigned.filter(job => job.allocation_id === row.id), bestEffort: row.gpu_best_effort ?? false,
    }));
    const ack = waiting.length > 0 ? await this.ackEndpoint(tx) : null;
    if (ack) endpoints.push(ack);

    const fits = (endpoint: Endpoint, job: WaitingAsrJob) => {
      const expiry = endpoint.allocation?.gpu_expires_at;
      return !expiry || expiry.getTime() > now + (asrWorkSeconds(job.gpu_audio_seconds, endpoint.device) + deliveryAllowanceSeconds) * 1000;
    };
    const assign = async (job:WaitingAsrJob) => {
      const candidates = endpoints.filter(endpoint => (!job.world || endpoint.device!=='cpu') && fits(endpoint, job))
        .sort((a, b) => (job.gpu_recovered_at ? Number(a.bestEffort) - Number(b.bestEffort) : 0)
          || asrWorkSeconds(job.gpu_audio_seconds, a.device, a.candidate) - asrWorkSeconds(job.gpu_audio_seconds, b.device, b.candidate)
          || b.busy.length - a.busy.length || Number(b.bestEffort) - Number(a.bestEffort));
      let target = candidates.find(e=>e.busy.length<e.slots);
      if (!target && !job.world) {
        for (const endpoint of candidates) {
          if (endpoint.allocation && endpoint.busy.length===endpoint.slots && await yieldWorldReservation(tx,endpoint.allocation.id,endpoint.busy)) {
            target = endpoint;
            break;
          }
        }
      }
      if (!target) return 'overflow';
      if (!await this.admit(tx,job,target)) return 'changed';
      if (target.ackKey && target.busy.length === 0) await this.options.ack!.store.markBusy(tx);
      target.busy.push({ gpu_audio_seconds: job.gpu_audio_seconds, gpu_accepted_at: null });
      return 'assigned';
    };
    const remaining: WaitingAsrJob[] = [];
    const overflow: WaitingAsrJob[] = [];
    for (const job of waiting) {
      const result = await assign(job);
      if (result==='overflow') overflow.push(job);
      if (result==='changed') remaining.push(job);
    }
    const slots = overflow.length ? this.slots(endpoints, now) : [];
    const fallback = this.options.tianlai && overflow.length
      ? tianlaiFallbacks(overflow, slots, now, this.options.idleMs, this.options.inventory) : undefined;
    for (const job of overflow) {
      if (fallback?.has(job.task_id)) await this.admit(tx, job);
      else remaining.push(job);
    }

    // Decide P0 expansion before a background reservation can change the forecast.
    if (remaining.length) await this.expandIfNeeded(tx, remaining, endpoints, now, slots);
    const gpu = endpoints.filter(e=>e.device!=='cpu');
    const free = () => gpu.some(e=>e.busy.length<e.slots);
    if (!remaining.length && free() && waiting.length<dispatchWindow) {
      for (const job of await this.worldWaiting(tx)) {
        if (!free()) break;
        await assign(job);
      }
    }
    if (this.options.fixed) return;
    for (const endpoint of endpoints) {
      const row = endpoint.allocation;
      if (!row) continue;
      if (endpoint.busy.length) {
        if (row.gpu_idle_since) await tx.query('UPDATE funasr_allocations SET gpu_idle_since=NULL WHERE id=$1', [row.id]);
      } else if (idleExpired(row)
        || (remaining.length > 0 && remaining.every(job => !fits(endpoint, job)))) {
        await this.retire(tx, row.id);
      } else if (!row.gpu_idle_since) {
        await tx.query('UPDATE funasr_allocations SET gpu_idle_since=now() WHERE id=$1', [row.id]);
      }
    }
    if (!remaining.length && !gpu.length && (await this.worldWaiting(tx,true)).length && !(await this.waiting(tx,true)).length) {
      await this.expandIfNeeded(tx, [], endpoints, now, []);
    }
  }

  private async admit(tx: pg.PoolClient, job: WaitingAsrJob, target?: Endpoint) {
    const current = await tx.query(`SELECT 1 FROM tasks t JOIN funasr_jobs j ON j.task_id=t.id
        WHERE t.id=$1 AND t.state='queued' AND t.external_state='none' AND t.cancel_requested_at IS NULL
        AND j.gpu_waiting_at<=now() AND j.allocation_id IS NULL AND j.ack_pool_key IS NULL
        AND j.finished_at IS NULL
        AND ${job.world ? worldEligible+` AND NOT EXISTS (SELECT 1 ${acsWaitingJobsSql} AND ${personalEligible})` : personalEligible}
        FOR UPDATE OF t,j SKIP LOCKED`, [job.task_id,this.options.waitMs]);
    if (!current.rowCount) return false;

    const admitted = await tx.query(`UPDATE funasr_jobs SET allocation_id=$2,base_url=$3,
        deadline_at=now()+$4*interval '1 millisecond',gpu_waiting_at=NULL,ack_pool_key=$5
        WHERE task_id=$1 AND ($2::uuid IS NULL OR EXISTS (
          SELECT 1 FROM funasr_allocations WHERE id=$2 AND state='active' FOR SHARE))`,
      [job.task_id, target?.allocation?.id ?? null, target?.baseUrl ?? tianlaiUrl,
        target ? this.options.taskTimeoutMs : tianlaiTimeoutMs, target?.ackKey ?? null]);
    if (!admitted.rowCount) return false;
    await tx.query('UPDATE tasks SET available_at=now() WHERE id=$1', [job.task_id]);
    await enqueueIntent(tx, job.task_id);
    return true;
  }

  private slots(endpoints: Endpoint[], now: number) {
    return endpoints.flatMap(endpoint => {
      const estimates = endpoint.busy.map(job => asrWorkSeconds(job.gpu_audio_seconds, endpoint.device, endpoint.candidate)
        - (job.gpu_accepted_at ? (now - job.gpu_accepted_at.getTime()) / 1000 : 0));
      if (estimates.length > endpoint.slots) estimates.sort((a, b) => b - a);
      const expires = endpoint.allocation?.gpu_expires_at;
      return Array.from({ length: endpoint.slots }, (_, i) => ({ device: endpoint.device, candidate: endpoint.candidate,
        expiresIn: expires ? (expires.getTime() - now) / 1000 : undefined, availableIn: estimates[i] ?? Infinity }));
    });
  }

  private async expandIfNeeded(tx: pg.PoolClient, waiting: WaitingAsrJob[], endpoints: Endpoint[], now: number,
    slots: ReturnType<AcsFunAsrPool['slots']>) {
    const { rows: [totals] } = await tx.query<{ count: number; active: boolean; starting: boolean; cooling: boolean; gpu:boolean }>(`SELECT
      count(*)::int AS count,
      coalesce(bool_or(state='active'),false) AS active,
      coalesce(bool_or(state='active' AND gpu_url IS NULL),false) AS starting,
      coalesce(bool_or(state='active' AND compute_device IS DISTINCT FROM 'cpu'),false) AS gpu,
      ${acsRetryPendingSql} AS cooling
      FROM funasr_allocations WHERE provider='acs' AND state<>'released'`);
    if (totals!.count >= this.options.maxPods || totals!.starting || totals!.cooling) return;
    if (!waiting.length) {
      if (!totals!.gpu) {
        await tx.query("INSERT INTO funasr_allocations(id,provider,world_only) VALUES($1,'acs',true)",[randomUUID()]);
        this.logger?.info({currentPods:totals!.count},'FunASR ACS allocation requested for overdue world audio');
      }
      return;
    }
    const projected = slots.map(slot => ({ ...slot, availableIn: slot.availableIn === Infinity ? 0
      : slot.availableIn <= 0 ? 30 : slot.availableIn }));
    const helps = needsExtraCompute(waiting, projected, slots.every(slot => slot.availableIn <= 0), now, this.options.inventory);
    if (helps || (!totals!.active && !endpoints.some(endpoint => endpoint.ackKey))) {
      await tx.query("INSERT INTO funasr_allocations(id,provider) VALUES($1,'acs')", [randomUUID()]);
      this.logger?.info({ currentPods: totals!.count, waiting: waiting.length }, 'FunASR ACS allocation requested');
    }
  }
}
