import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';
import type { FunAsrWorkflowConfig } from '../../config/funasr.js';
import { FunAsrError, type FunAsrClient, type FunAsrEvent } from '../../integrations/funasr/client.js';
import type { AckCpuComputeConfig } from '../../integrations/funasr-compute/config.js';
import type { FunAsrCompute } from '../../integrations/funasr-compute/index.js';
import { readFunAsrCpuCapacity } from '../../integrations/funasr-compute/health.js';
import type { BillingService } from '../billing/service.js';
import { transaction } from '../identity/store.js';
import type { StoragePort } from '../storage/port.js';
import type { Attempt, ExternalTaskExecutor } from '../tasks/execution.js';
import { deferTaskAttemptTx } from '../tasks/external-continuation.js';
import { finalizeTaskTx, lockOwnedAttemptTx } from '../tasks/lifecycle.js';
import { hash, linkExtractionKind } from '../tasks/model.js';
import { finalizeUnsuccessfulTaskTx } from '../tasks/reservations.js';
import { FunAsrAllocations } from './allocations.js';
import { AcsFunAsrPool } from './gpu-pool.js';
import type { AckNodePoolCoordinator } from '../processing-nodes/ack-pool-coordinator.js';
import type { ComputeStatusCache } from '../processing-nodes/compute-status.js';
import type { FunAsrNodePoolStore } from './node-pool-store.js';
import { assetInput, type FunAsrJob, type FunAsrStore } from './store.js';
import type { VoiceprintAssociation } from '../voiceprint/association.js';

type Settings = Extract<FunAsrWorkflowConfig, { role: 'worker' }>;
type AckCapacity = { coordinator: AckNodePoolCoordinator; store: FunAsrNodePoolStore; settings: AckCpuComputeConfig };
type Capacity = { compute: FunAsrCompute; ackFallback?: AckCapacity; reportGpu?: () => Promise<void>; gpuCache?: ComputeStatusCache } | AckCapacity;
interface AudioResource {
  object_key: string; object_version: string; mime_type: string; size_bytes: string; file_name: string;
  duration_ms?: unknown; generated_pcm?: boolean;
}
const remaining = (at: Date) => Math.max(0, at.getTime() - Date.now());
const retryMs = (attempts: number) => Math.min(60_000, 3000 * 2 ** Math.min(5, attempts));

export class FunAsrJobs implements ExternalTaskExecutor {
  private readonly allocations?: FunAsrAllocations;
  private readonly ack?: AckCapacity;
  private readonly gpuPool?: AcsFunAsrPool;

  constructor(private readonly pool: pg.Pool, private readonly config: Settings,
    private readonly capacity: Capacity, private readonly client: FunAsrClient,
    private readonly storage: StoragePort, private readonly storageDriver: string, private readonly storageBucket: string | undefined,
    private readonly store: FunAsrStore, private readonly billing: BillingService,
    private readonly voiceprints?: VoiceprintAssociation, private readonly logger?: FastifyBaseLogger) {
    if ('coordinator' in capacity) this.ack = capacity;
    else if (config.compute.provider !== 'ack-cpu') {
      this.allocations = new FunAsrAllocations(pool, capacity.compute, config.compute.provider, config.idleMs);
      if (config.compute.provider === 'acs' && config.maxComputePods !== undefined) {
        this.gpuPool = new AcsFunAsrPool(pool, capacity.compute, {
          maxPods: config.maxComputePods, idleMs: config.idleMs, waitMs: config.computeWaitMs,
          taskTimeoutMs: config.taskTimeoutMs, ack: capacity.ackFallback,
        }, logger, capacity.gpuCache);
      }
      this.ack = capacity.ackFallback;
    }
  }

  async collect(signal?: AbortSignal) {
    const report = 'compute' in this.capacity ? this.capacity.reportGpu : undefined;
    // Check the ACK slots under the same lock as its coordinator, before that coordinator starts cloud I/O.
    const collect = this.gpuPool
      ? this.gpuPool.collect(signal).finally(() => this.ack?.coordinator.collect(signal))
      : Promise.all([this.allocations?.collect(signal), this.ack?.coordinator.collect(signal)]);
    await Promise.all([collect, report?.().catch(() => undefined)]);
  }

  async fail(a: Attempt, code: string, retryable: boolean): Promise<boolean> {
    if (a.signal?.aborted) return false;
    const maxAge = this.config.computeWaitMs + this.config.taskTimeoutMs;
    const { rows: [job] } = await this.pool.query<Pick<FunAsrJob, 'ack_pool_key' | 'gpu_recovered_at' | 'gpu_enqueued_at' | 'base_url'>>(
      'SELECT ack_pool_key,gpu_recovered_at,gpu_enqueued_at,base_url FROM funasr_jobs WHERE task_id=$1', [a.task.id]);
    const age = Date.now() - (job?.gpu_recovered_at ?? a.task.created_at).getTime();
    const legacyAckInFlight = job?.ack_pool_key && job.base_url && job.gpu_enqueued_at === null;
    return retryable && (legacyAckInFlight || age < maxAge)
      ? this.defer(a, 5000, true)
      : this.finish(a, code);
  }

  async execute(a: Attempt): Promise<boolean> {
    const prepared = await transaction(this.pool, async tx => {
      const task = await lockOwnedAttemptTx(tx, a);
      if (!task) return;
      const job = await this.store.forTask(tx, task.id);
      const eligible = job.base_url || job.event_id ? true : await this.store.isCurrent(tx, task.user_id!, job);
      let cpuOnly = false;
      if (!job.base_url && eligible && !task.cancel_requested_at && !job.allocation_id && this.allocations) {
        cpuOnly = this.config.compute.provider === 'acs' && job.gpu_enqueued_at === null
          && (!job.ack_pool_key || Boolean(this.gpuPool)) && await this.store.cpuOnly(tx, task);
        if (cpuOnly && !job.ack_pool_key) {
          if (!this.ack) throw new Error('FUNASR_ACK_CAPACITY_UNAVAILABLE');
          job.ack_pool_key = this.ack.store.key;
          await tx.query('UPDATE funasr_jobs SET ack_pool_key=$2 WHERE task_id=$1', [task.id, job.ack_pool_key]);
        } else if (!this.gpuPool && !job.ack_pool_key) {
          job.allocation_id = await this.allocations.assign(tx, task.id);
        }
      }
      return { job, eligible, cpuOnly, age: Date.now() - (job.gpu_recovered_at ?? task.created_at).getTime(), cancelled: Boolean(task.cancel_requested_at),
        submissionUnknown: task.external_state === 'unknown' };
    });
    if (!prepared) return false;
    const { job, eligible, cpuOnly, age, cancelled, submissionUnknown } = prepared;
    if (job.event_id) return this.settle(a, job);
    if (!job.base_url) {
      if (cancelled || !eligible) return this.finish(a, 'FUNASR_ASSET_SUPERSEDED', true);
      if (job.ack_pool_key && job.ack_pool_key !== this.ack?.store.key) {
        return this.defer(a, 0, false, async tx => {
          await tx.query('UPDATE funasr_jobs SET ack_pool_key=NULL WHERE task_id=$1 AND base_url IS NULL', [a.task.id]);
        }, 'queued');
      }
      if (this.ack && (!this.allocations || (job.ack_pool_key && (!this.gpuPool || cpuOnly)))) {
        if (age >= this.config.computeWaitMs + this.ack.settings.startupTimeoutMs) return this.finish(a, 'FUNASR_COMPUTE_TIMEOUT');
        return this.provisionAck(a, job);
      }
      if (this.gpuPool) {
        if (age >= this.config.computeWaitMs) return this.finish(a, 'FUNASR_COMPUTE_TIMEOUT');
        return this.waitForCompute(a, this.config.computeWaitMs - age);
      }
      if (age >= this.config.computeWaitMs) {
        return this.ack && job.allocation_id ? this.queueAckFallback(a, job.allocation_id, false) : this.finish(a, 'FUNASR_COMPUTE_TIMEOUT');
      }
      return this.provision(a, job.allocation_id!);
    }
    const left = this.executionTimeLeft(job);
    if (!left) {
      const recovered = !cancelled && (job.remote_task_id || submissionUnknown) ? await this.recoverLostAcs(a, job) : undefined;
      return recovered ?? this.finish(a, 'FUNASR_TASK_TIMEOUT');
    }
    if (!job.remote_task_id) {
      // A lost 202 is reconciled with the same request key and instance. A cancelled upload can still callback.
      if (cancelled && this.gpuPool && !submissionUnknown) return this.finish(a, 'FUNASR_ASSET_SUPERSEDED', true);
      if (cancelled && !job.ack_pool_key) {
        const resolved = this.gpuPool && submissionUnknown ? await this.recoverLostAcs(a, job) : undefined;
        return resolved ?? this.defer(a, left);
      }
      if (cancelled && !submissionUnknown) return this.finish(a, 'FUNASR_ASSET_SUPERSEDED', true);
      if (this.gpuPool && job.allocation_id) {
        if (submissionUnknown && !await this.originalEndpoint(job, a.signal)) {
          return await this.recoverLostAcs(a, job) ?? this.defer(a, Math.min(left, 3000));
        }
        if (!submissionUnknown && (!await this.gpuPool.reserved(job.allocation_id, job.base_url) ||
          !await this.originalEndpoint(job, a.signal))) {
          return this.requeueCompute(a, 2000);
        }
      }
      return this.submit(a, job);
    }
    const wait = remaining(job.poll_at!);
    if (wait) return this.defer(a, Math.min(left, wait));
    return this.poll(a, job, left);
  }

  private executionTimeLeft(job: FunAsrJob) {
    return job.ack_pool_key && job.gpu_enqueued_at === null ? Infinity : remaining(job.deadline_at!);
  }

  private async waitForCompute(a: Attempt, delay: number) {
    const outcome = await transaction(this.pool, async tx => {
      const task = await lockOwnedAttemptTx(tx, a);
      if (!task) return 'stale';
      const current = await this.store.forTask(tx, task.id);
      if (current.gpu_waiting_at === null || current.ack_pool_key) {
        const audio = await this.audioSource(tx, task.user_id!, current, true);
        if (!audio) return 'missing';
        const duration = audio.duration_ms;
        const seconds = typeof duration === 'number' && Number.isSafeInteger(duration) && duration > 0 && duration <= 21_600_000
          ? duration / 1000 : audio.generated_pcm ? (Number(audio.size_bytes) - 44) / 32_000 : null;
        await tx.query(`UPDATE funasr_jobs SET allocation_id=NULL,ack_pool_key=NULL,callback_url=NULL,
          gpu_waiting_at=now(),gpu_enqueued_at=coalesce(gpu_enqueued_at,now()),gpu_audio_seconds=$2 WHERE task_id=$1`,
          [task.id, seconds !== null && seconds > 0 && seconds <= 21_600 ? seconds : null]);
      }
      await deferTaskAttemptTx(tx, task, a, delay, 'queued');
      return 'deferred';
    });
    if (outcome === 'missing') return this.finish(a, 'FUNASR_RESOURCE_UNAVAILABLE');
    if (outcome === 'deferred') this.gpuPool!.wake();
    a.stepOutcome = outcome;
    return false;
  }

  private async originalEndpoint(job: FunAsrJob, signal?: AbortSignal) {
    if (!this.gpuPool || !job.allocation_id || !('compute' in this.capacity)) return true;
    try {
      return await this.capacity.compute.selectedEndpointMatches?.(job.allocation_id, job.base_url!, signal) ?? true;
    } catch {
      signal?.throwIfAborted();
      return false;
    }
  }

  private async provision(a: Attempt, id: string) {
    if (!('compute' in this.capacity)) throw new Error('FUNASR_COMPUTE_CONFIGURATION_CHANGED');
    let status;
    try {
      await this.capacity.compute.start(id, a.signal);
      status = await this.capacity.compute.status(id, a.signal);
    } catch (error) {
      if (a.signal?.aborted) return false;
      if (error instanceof Error && error.message === 'FUNASR_COMPUTE_CONFIGURATION_CHANGED') {
        return this.replaceAllocation(a, id);
      }
      return this.defer(a, 5000);
    }
    if (status.state !== 'ready') {
      if (status.state === 'starting') return this.defer(a, 3000);
      if (status.state === 'failed' && this.ack) return this.queueAckFallback(a, id, true);
      return this.replaceAllocation(a, id);
    }
    const { baseUrl } = status;
    this.logger?.info({ taskId: a.task.id, allocationId: id, ageMs: Date.now() - a.task.created_at.getTime() }, 'FunASR compute ready for upload');
    // Persist the provider destination before upload. Callbacks can arrive before the HTTP response.
    const job = await transaction(this.pool, async tx => {
      if (!await lockOwnedAttemptTx(tx, a)) return;
      return (await tx.query<FunAsrJob>(`UPDATE funasr_jobs SET base_url=$2, deadline_at=now()+$3*interval '1 millisecond'
        WHERE task_id=$1 RETURNING *`, [a.task.id, baseUrl, this.config.taskTimeoutMs])).rows[0];
    });
    return job ? this.submit(a, job) : false;
  }

  private async provisionAck(a: Attempt, job: FunAsrJob) {
    const ack = this.ack!;
    const { settings } = ack;
    // A previous provider's allocation must be drained before changing providers.
    if (job.allocation_id) return this.defer(a, 5000, false, undefined, 'queued');

    const admit = () => transaction(this.pool, async tx => {
      const task = await lockOwnedAttemptTx(tx, a);
      if (!task || task.cancel_requested_at || !await ack.store.tryLockTransaction(tx)) return;
      const pool = await ack.store.read(tx);
      if (!pool.readyAt || pool.maxConcurrency === null || pool.desiredOperation !== null) return;
      const capacity = Math.min(pool.maxConcurrency, settings.submissionConcurrency ?? pool.maxConcurrency);
      if ((await ack.store.counts(tx)).active >= capacity) return;
      // A job may finish before the coordinator's next poll. Cancel idle in
      // the same transaction that admits it so the window starts over either way.
      if (pool.idleSince) await ack.store.markBusy(tx);
      return (await tx.query<FunAsrJob>(`UPDATE funasr_jobs SET ack_pool_key=$2,base_url=$3,
        deadline_at=now()+$4*interval '1 millisecond' WHERE task_id=$1 RETURNING *`,
      [task.id, ack.store.key, settings.baseUrl, this.config.taskTimeoutMs])).rows[0];
    });

    let admitted = await admit();
    if (!admitted && (a.attempt === 1 || (job.ack_pool_key === ack.store.key && !(await ack.store.read()).startedAt))) {
      // A task can first reach ACK on a later attempt after GPU scheduling. Start
      // a cold pool immediately and let the existing scan monitor its startup.
      await ack.coordinator.collect(a.signal);
      admitted = await admit();
    }
    return admitted ? this.submit(a, admitted) : this.defer(a, 1000, false, undefined, 'queued');
  }

  private queueAckFallback(a: Attempt, allocationId: string | null, retire: boolean) {
    const ack = this.ack!;
    return this.defer(a, 0, false, async (tx, job) => {
      if (job.base_url || job.event_id || job.allocation_id !== allocationId) return;
      if (retire && allocationId) await this.allocations!.retire(allocationId, tx);
      // A pool key without a base URL records the queued fallback without occupying a CPU slot.
      await tx.query('UPDATE funasr_jobs SET ack_pool_key=$2,allocation_id=NULL,callback_url=NULL,gpu_waiting_at=NULL WHERE task_id=$1', [a.task.id, ack.store.key]);
    }, 'queued');
  }

  private async cpuReady(baseUrl: string, signal?: AbortSignal) {
    return (await readFunAsrCpuCapacity(baseUrl, signal, this.config.compute.provider === 'acs')) !== null;
  }

  private async replaceAllocation(a: Attempt, id: string) {
    await this.allocations!.retire(id);
    return this.defer(a, 5000, false, async tx => {
      await tx.query('UPDATE funasr_jobs SET allocation_id=NULL WHERE task_id=$1 AND base_url IS NULL', [a.task.id]);
    });
  }

  private async submit(a: Attempt, job: FunAsrJob) {
    if (job.ack_pool_key && !await this.cpuReady(job.base_url!, a.signal)) {
      if (job.gpu_enqueued_at !== null && a.task.external_state === 'none') return this.requeueCompute(a, 2000);
      return this.defer(a, 1000);
    }
    const prepared = await transaction(this.pool, async tx => {
      const task = await lockOwnedAttemptTx(tx, a);
      if (!task) return;
      const current = await this.store.forTask(tx, task.id);
      if (current.event_id) return { state: 'changed' } as const;
      const replay = task.external_state === 'unknown';
      if (task.cancel_requested_at && !replay) {
        if (current.ack_pool_key) return { state: 'superseded' } as const;
        return { state: 'changed' } as const;
      }
      if (!replay && !await this.store.isCurrent(tx, task.user_id!, current)) {
        return { state: 'superseded' } as const;
      }
      const resource = await this.audioSource(tx,task.user_id!,current);
      if (!resource) return replay ? { state: 'replay_unavailable' } as const : { state: 'unavailable' } as const;
      const callbackOrigin = (current.ack_pool_key && this.ack?.settings.callbackOrigin) || this.config.callbackOrigin;
      const callbackUrl = current.callback_url ?? new URL(`/internal/v1/funasr/callbacks/${current.submission_id}`, callbackOrigin).href;
      await tx.query('UPDATE funasr_jobs SET upload_attempts=upload_attempts+1,callback_url=$2 WHERE task_id=$1',
        [task.id, callbackUrl]);
      await tx.query("UPDATE tasks SET external_state='unknown' WHERE id=$1", [task.id]);
      return { state: 'send', resource, callbackUrl, replay } as const;
    });
    if (!prepared) return false;
    if (prepared.state === 'changed') return this.defer(a, 0);
    if (prepared.state === 'superseded') return this.finish(a, 'FUNASR_ASSET_SUPERSEDED', true);
    if (prepared.state === 'replay_unavailable') return this.defer(a, retryMs(job.upload_attempts));
    if (prepared.state === 'unavailable') return this.finish(a, 'FUNASR_RESOURCE_UNAVAILABLE');
    const { resource } = prepared;
    const started = performance.now();
    const timing = { taskId: a.task.id, provider: job.ack_pool_key ? 'ack-cpu' : this.config.compute.provider,
      attempt: job.upload_attempts + 1, replay: prepared.replay };
    this.logger?.info({ ...timing, ageMs: Date.now() - a.task.created_at.getTime() }, 'FunASR upload started');
    let response;
    try {
      const body = await this.storage.read(resource.object_key, undefined, resource.object_version);
      response = await this.client.submit(job.base_url!, {
        body, filename: resource.file_name, mimeType: resource.mime_type, sizeBytes: Number(resource.size_bytes),
        callbackUrl: prepared.callbackUrl,
        idempotencyKey: job.ack_pool_key ? job.task_id : job.submission_id,
      }, a.signal);
    } catch (error) {
      if (a.signal?.aborted) return false;
      this.logger?.warn({ ...timing, elapsedMs: Math.round(performance.now() - started),
        code: error instanceof FunAsrError ? error.code : 'FUNASR_UPLOAD_SOURCE_ERROR',
        status: error instanceof FunAsrError ? error.status : undefined }, 'FunASR upload did not return a receipt');
      if (error instanceof FunAsrError && error.status === 429) {
        const delay = job.ack_pool_key ? Math.max(retryMs(job.upload_attempts), error.retryAfterMs ?? 0)
          : Math.max(1000, error.retryAfterMs ?? retryMs(job.upload_attempts));
        if (prepared.replay) return this.defer(a, Math.min(delay, this.executionTimeLeft(job)));
        const admissionEnd = (job.gpu_recovered_at ?? a.task.created_at).getTime() + this.config.computeWaitMs;
        return this.deferRejectedSubmission(a, job.ack_pool_key && job.gpu_enqueued_at === null ? delay
          : Math.min(delay, Math.max(0, admissionEnd - Date.now())));
      }
      if (error instanceof FunAsrError && !error.retryable && !prepared.replay) return this.finish(a, error.code);
      if (job.ack_pool_key) return this.defer(a, retryMs(job.upload_attempts));
      if (error instanceof FunAsrError && error.retryable) {
        const recovered = await this.recoverLostAcs(a, job);
        if (recovered !== undefined) return recovered;
      }
      if (prepared.replay && job.upload_attempts >= 3) {
        return this.defer(a, remaining(job.deadline_at!));
      }
      return this.defer(a, retryMs(job.upload_attempts));
    }
    this.logger?.info({ ...timing, elapsedMs: Math.round(performance.now() - started),
      ageMs: Date.now() - a.task.created_at.getTime() }, 'FunASR upload accepted');
    return this.defer(a, this.config.callbackWaitMs, false, async (tx, current) => {
      if (current.remote_task_id && current.remote_task_id !== response.taskId) throw new Error('FUNASR_SUBMISSION_RECEIPT_CONFLICT');
      await tx.query(`UPDATE funasr_jobs SET remote_task_id=$2,poll_at=now()+$3*interval '1 millisecond',
        gpu_accepted_at=CASE WHEN remote_task_id IS NULL THEN now() ELSE gpu_accepted_at END,
        deadline_at=CASE WHEN (ack_pool_key IS NULL OR gpu_enqueued_at IS NOT NULL) AND event_id IS NULL AND remote_task_id IS NULL
          THEN now()+$4*interval '1 millisecond' ELSE deadline_at END WHERE task_id=$1`,
        [a.task.id, response.taskId, this.config.callbackWaitMs, this.config.taskTimeoutMs]);
      await tx.query("UPDATE tasks SET external_state='submitted' WHERE id=$1", [a.task.id]);
    });
  }

  private async audioSource(tx: pg.PoolClient, user: string, job: FunAsrJob, estimate = false) {
    if (job.link_task_id === null) {
      return (await tx.query<AudioResource>(`SELECT object_key,object_version,mime_type,size_bytes,file_name
        ${estimate ? `,meta->'durationMs' AS duration_ms,EXISTS (SELECT 1 FROM video_transcription_jobs v
          WHERE v.audio_resource_id=resources.resource_id AND v.output_version=resources.object_version) AS generated_pcm` : ''}
        FROM resources
        WHERE resource_id=$1 AND user_id=$2 AND status='ready' AND storage_driver=$3
          AND storage_bucket IS NOT DISTINCT FROM $4`, [job.resource_id,user,this.storageDriver,this.storageBucket ?? null])).rows[0];
    }
    if (this.storageDriver !== 'aliyun-oss' || !this.storageBucket) return;
    return (await tx.query<AudioResource>(`SELECT p.resource_id::text AS object_key,p.output_version AS object_version,
      p.output_bytes AS size_bytes,'audio/wav' AS mime_type,'audio.wav' AS file_name,true AS generated_pcm
      FROM link_media_parts p JOIN tasks parent ON parent.id=p.link_task_id
      WHERE p.link_task_id=$1 AND p.resource_id=$2 AND p.asr_task_id=$3 AND parent.user_id=$4 AND parent.kind=$5
        AND p.output_bucket=$6 AND p.output_version IS NOT NULL AND p.output_bytes>0`,
    [job.link_task_id,job.resource_id,job.task_id,user,linkExtractionKind,this.storageBucket])).rows[0];
  }

  private deferRejectedSubmission(a: Attempt, delay: number) {
    // A definite 429 before any uncertain submission does not occupy a Pod slot.
    // Keep the submission identity, callback URL, original Resource and retry history.
    return this.defer(a, delay, false, async (tx, current) => {
      if (current.event_id || current.remote_task_id) return;
      if (this.gpuPool && (current.allocation_id || current.gpu_enqueued_at)) return this.resetReservation(tx, a.task.id, delay);
      await tx.query(`UPDATE funasr_jobs SET ack_pool_key=CASE WHEN $2 THEN ack_pool_key ELSE NULL END,
        base_url=NULL,deadline_at=NULL WHERE task_id=$1`, [a.task.id, Boolean(this.allocations && this.ack)]);
      await tx.query("UPDATE tasks SET external_state='none' WHERE id=$1", [a.task.id]);
    }, 'queued');
  }

  private requeueCompute(a: Attempt, delay: number) {
    return this.defer(a, delay, false, (tx, job) => {
      if (!job.event_id && !job.remote_task_id) return this.resetReservation(tx, a.task.id, delay);
      return Promise.resolve();
    }, 'queued');
  }

  private async resetReservation(tx: pg.PoolClient, taskId: string, delay: number) {
    await tx.query(`UPDATE funasr_jobs SET allocation_id=NULL,ack_pool_key=NULL,base_url=NULL,deadline_at=NULL,callback_url=NULL,
      gpu_enqueued_at=coalesce(gpu_enqueued_at,now()),
      gpu_waiting_at=now()+$2*interval '1 millisecond' WHERE task_id=$1`, [taskId, delay]);
    await tx.query("UPDATE tasks SET external_state='none' WHERE id=$1", [taskId]);
  }

  private async poll(a: Attempt, job: FunAsrJob, left: number) {
    if (!await this.originalEndpoint(job, a.signal)) {
      return await this.recoverLostAcs(a, job) ?? this.deferPoll(a, job, left);
    }
    let result;
    try { result = await this.client.result(job.base_url!, job.remote_task_id!, a.signal); }
    catch (error) {
      if (a.signal?.aborted) return false;
      if (error instanceof FunAsrError && !error.retryable && !job.ack_pool_key) return this.finish(a, error.code);
      return await this.recoverLostAcs(a, job) ?? this.deferPoll(a, job, left);
    }
    if (result.state === 'pending') return this.deferPoll(a, job, left);
    if (result.state === 'consumed') {
      // Re-read under the same task lock as the signed callback. If the local
      // event is absent, record a distinct failure and never replay a known-consumed task.
      return this.finish(a, job.ack_pool_key ? 'FUNASR_DELIVERY_RECONCILIATION_REQUIRED' : 'FUNASR_RESULT_CONSUMED');
    }
    if (result.state === 'missing') {
      if (!job.ack_pool_key) {
        if (this.config.compute.provider !== 'acs') return this.finish(a, 'FUNASR_REMOTE_TASK_LOST');
        return await this.recoverLostAcs(a, job) ?? this.deferPoll(a, job, left);
      }
      if (!await this.cpuReady(job.base_url!, a.signal)) return this.deferPoll(a, job, left);
      if (job.gpu_enqueued_at !== null) return this.handleLostTask(a, job);
      await this.ack?.coordinator.collect(a.signal);
      return this.restoreLostTask(a, job);
    }
    const receipt: FunAsrEvent = result.event;
    const saved = await transaction(this.pool, async tx => {
      const task = await lockOwnedAttemptTx(tx, a);
      if (!task) return;
      const current = await this.store.forTask(tx, task.id);
      await this.store.record(tx, task, current, receipt, 'poll');
      return this.store.forTask(tx, task.id);
    });
    return saved ? this.settle(a, saved) : false;
  }

  private async recoverLostAcs(a: Attempt, job: FunAsrJob) {
    if (!job.allocation_id || this.config.compute.provider !== 'acs' || !('compute' in this.capacity)) return;
    try {
      if (!await this.capacity.compute.selectedPodGone?.(job.allocation_id, a.signal)) return;
    } catch {
      a.signal?.throwIfAborted();
      return;
    }
    return this.handleLostTask(a, job);
  }

  private handleLostTask(a: Attempt, job: FunAsrJob) {
    if (a.task.cancel_requested_at) return this.finish(a, 'FUNASR_ASSET_SUPERSEDED', true);
    return job.gpu_recovered_at ? this.finish(a, 'FUNASR_REMOTE_TASK_LOST') : this.restoreLostTask(a, job);
  }

  private restoreLostTask(a: Attempt, job: FunAsrJob) {
    // Detach the lost process and fence its callbacks in the same transaction.
    return this.defer(a, 0, false, async (tx, current) => {
      if (current.event_id || current.submission_id !== job.submission_id || current.remote_task_id !== job.remote_task_id) return;
      if (current.allocation_id) await this.allocations!.retire(current.allocation_id, tx);
      await tx.query(`UPDATE funasr_jobs SET submission_id=$2,callback_url=NULL,remote_task_id=NULL,poll_at=NULL,
        poll_attempts=0,upload_attempts=0,deadline_at=NULL,gpu_accepted_at=NULL,gpu_waiting_at=NULL,
        gpu_recovered_at=CASE WHEN allocation_id IS NOT NULL OR gpu_enqueued_at IS NOT NULL THEN now() ELSE gpu_recovered_at END,allocation_id=NULL,
        ack_pool_key=CASE WHEN $3 AND gpu_enqueued_at IS NULL THEN ack_pool_key ELSE NULL END,base_url=NULL WHERE task_id=$1`,
      [a.task.id, randomUUID(), Boolean(this.allocations && this.ack)]);
      await tx.query("UPDATE tasks SET external_state='none' WHERE id=$1", [a.task.id]);
    }, 'queued');
  }

  private deferPoll(a: Attempt, job: FunAsrJob, left: number) {
    const delay = Math.min(left, retryMs(job.poll_attempts));
    return this.defer(a, delay, false, async tx => {
      await tx.query(`UPDATE funasr_jobs SET poll_attempts=poll_attempts+1,poll_at=now()+$2*interval '1 millisecond'
        WHERE task_id=$1`, [a.task.id, delay]);
    });
  }

  private async settle(a: Attempt, job: FunAsrJob) {
    // HTTP pull never consumes on read. ACK only after the transaction saving the event and asset has committed.
    if ((job.ack_pool_key || job.delivery === 'poll') && this.executionTimeLeft(job) > 0) {
      try {
        if (!await this.originalEndpoint(job, a.signal)) {
          if (job.allocation_id && 'compute' in this.capacity &&
            await this.capacity.compute.selectedPodGone?.(job.allocation_id, a.signal)) return this.finish(a);
          return this.deferAck(a, job);
        }
        const acknowledged = await this.client.ack(job.base_url!, job.remote_task_id!, job.event_id!, a.signal);
        if (job.ack_pool_key && acknowledged === 'missing' && !await this.cpuReady(job.base_url!, a.signal)) {
          return this.deferAck(a, job);
        }
      }
      catch (error) {
        if (a.signal?.aborted) return false;
        if (job.ack_pool_key || !(error instanceof FunAsrError) || error.retryable) return this.deferAck(a, job);
      }
    }
    return this.finish(a);
  }

  private async recognizeSpeakers(a: Attempt, voiceprints: VoiceprintAssociation) {
    try {
      const source = await transaction(this.pool, async tx => {
        const task = await lockOwnedAttemptTx(tx, a);
        if (!task?.user_id || task.cancel_requested_at) return;
        const current = await this.store.forTask(tx, task.id);
        if (!current.transcript) return 'receipt-missing' as const;
        if (current.link_task_id !== null && !await this.store.isCurrent(tx, task.user_id, current)) return;
        const transcript = await this.store.voiceprintInput(tx, task.user_id, current);
        if (!transcript) return;
        const resource = await this.audioSource(tx, task.user_id, current);
        if (resource) return { userId: task.user_id, transcript, resource };
      });
      if (source === 'receipt-missing') return source;
      if (source) {
        const { userId, transcript, resource } = source;
        return await voiceprints.recognize(userId, transcript,
          () => this.storage.read(resource.object_key, undefined, resource.object_version), Number(resource.size_bytes), a.signal);
      }
    } catch {
      if (!a.signal?.aborted) this.logger?.warn({ code: 'VOICEPRINT_ASSOCIATION_UNAVAILABLE' }, 'ASR speaker identity association skipped');
    }
  }

  private deferAck(a: Attempt, job: FunAsrJob) {
    const left = this.executionTimeLeft(job);
    return this.defer(a, Math.min(left, retryMs(job.poll_attempts)), true, async tx => {
      await tx.query('UPDATE funasr_jobs SET poll_attempts=poll_attempts+1 WHERE task_id=$1', [a.task.id]);
    });
  }

  private async defer(a: Attempt, delay: number, ignoreReceipt = false,
    update?: (tx: pg.PoolClient, job: FunAsrJob) => Promise<void>, waitState?: 'queued'): Promise<boolean> {
    const deferred = await transaction(this.pool, async tx => {
      const task = await lockOwnedAttemptTx(tx, a);
      if (!task) return false;
      const job = await this.store.forTask(tx, task.id);
      if (update) await update(tx, job);
      await deferTaskAttemptTx(tx, task, a, !ignoreReceipt && job.event_id ? 0 : delay, job.event_id ? undefined : waitState);
      return true;
    });
    a.stepOutcome = deferred ? 'deferred' : 'stale';
    return false;
  }

  private async finish(a: Attempt, failure?: string, superseded = false) {
    const voiceprints = this.voiceprints;
    const matches = voiceprints && !a.signal?.aborted ? await this.recognizeSpeakers(a, voiceprints) : undefined;
    if (a.signal?.aborted) return false;
    const outcome = await transaction(this.pool, async tx => {
      const task = await lockOwnedAttemptTx(tx, a);
      if (!task) return 'stale';
      const job = await this.store.forTask(tx, task.id);
      if (matches === 'receipt-missing' && job.transcript && !task.cancel_requested_at) {
        // The callback committed after the first read. Resume from its saved receipt.
        await deferTaskAttemptTx(tx, task, a, 0);
        return 'deferred';
      }
      if (!job.event_id && job.link_task_id === null) {
        await this.store.assets.finishAudioTranscription(tx, { userId: task.user_id!, traceId: task.trace_id },
          { ...assetInput(job), text: null });
      }
      await tx.query("UPDATE tasks SET external_state='none' WHERE id=$1", [task.id]);
      const abandonedLink = job.link_task_id !== null && (Boolean(task.cancel_requested_at) || !await this.store.isCurrent(tx,task.user_id!,job));
      const success = Boolean(job.transcript) && !abandonedLink;
      if (success && matches && matches !== 'receipt-missing' && voiceprints && task.user_id && !task.cancel_requested_at) {
        const current = await voiceprints.confirm(tx, task.user_id, matches);
        await this.store.associateSpeakers(tx, task.user_id, job, current);
      }
      const cancelled = !success && (superseded || abandonedLink || Boolean(task.cancel_requested_at)
        || Boolean(job.link_task_id === null && job.event_id && !job.asset_applied));
      const errorCode = success || cancelled ? null : job.error_code ?? failure ?? 'FUNASR_RESULT_MISSING';
      if (abandonedLink && job.event_id) {
        // Cancellation may race a receipt already written by the API. Drop unpublished text and
        // retain the explicit receipt outcome for both duplicate callbacks and rolling upgrades.
        await tx.query(`UPDATE funasr_jobs SET finished_at=now(),error_code='FUNASR_ASSET_SUPERSEDED',
          transcript=NULL,segment_count=NULL,speaker_ids='{}' WHERE task_id=$1`,[task.id]);
      } else {
        await tx.query('UPDATE funasr_jobs SET finished_at=now(),error_code=$2 WHERE task_id=$1', [task.id,errorCode]);
      }
      await tx.query('UPDATE task_attempts SET state=$3,error_code=$4,finished_at=now() WHERE task_id=$1 AND attempt_no=$2',
        [task.id, a.attempt, success ? 'succeeded' : cancelled ? 'cancelled' : 'failed', errorCode]);
      if (success) {
        const text = job.transcript!.text;
        const resultId = randomUUID();
        await tx.query('INSERT INTO task_results(id,task_id,attempt_no,digest,byte_count) VALUES($1,$2,$3,$4,$5)',
          [resultId, task.id, a.attempt, hash(text), Buffer.byteLength(text)]);
        await finalizeTaskTx(tx, task, { state: 'succeeded', resultId }, async () => {
          if (task.reservation_id) await this.billing.commitReservationTx(tx, task.reservation_id);
        });
      } else await finalizeUnsuccessfulTaskTx(tx, { ...task, external_state: 'none' }, cancelled
        ? { state: 'cancelled' } : { state: 'failed', errorCode: errorCode!, retryable: false });
      return 'recorded';
    });
    a.stepOutcome = outcome;
    return outcome === 'recorded';
  }
}
