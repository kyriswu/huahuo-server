import { randomUUID } from 'node:crypto';
import type { FastifyBaseLogger } from 'fastify';
import type pg from 'pg';
import type { FunAsrWorkflowConfig } from '../../config/funasr.js';
import { COMPUTE_READINESS_POLL_MS } from '../../lib/compute-readiness.js';
import { FunAsrError, type FunAsrClient, type FunAsrEvent } from '../../integrations/funasr/client.js';
import { TianlaiClient, TianlaiError, tianlaiErrorCode, tianlaiInputError, tianlaiUrl } from '../../integrations/funasr/tianlai.js';
import type { AckCpuComputeConfig } from '../../integrations/funasr-compute/config.js';
import type { FunAsrCompute } from '../../integrations/funasr-compute/index.js';
import { readFunAsrCpuCapacity } from '../../integrations/funasr-compute/health.js';
import type { BillingService } from '../billing/service.js';
import { DomainError, transaction } from '../identity/store.js';
import type { StoragePort } from '../storage/port.js';
import type { Attempt, ExternalTaskExecutor } from '../tasks/execution.js';
import { deferTaskAttemptTx } from '../tasks/external-continuation.js';
import { finalizeTaskTx, lockOwnedAttemptTx } from '../tasks/lifecycle.js';
import { hash, terminal, type TaskRow } from '../tasks/model.js';
import { finalizeBusinessFailureTx, finalizeBusinessSuccessTx } from '../tasks/business-finalization.js';
import { FunAsrAllocations } from './allocations.js';
import { AcsFunAsrPool, gpuWaitStartedAt } from './gpu-pool.js';
import type { AckNodePoolCoordinator } from '../processing-nodes/ack-pool-coordinator.js';
import type { ComputeStatusCache } from '../processing-nodes/compute-status.js';
import type { FunAsrNodePoolStore } from './node-pool-store.js';
import { assetInput, type FunAsrJob, type FunAsrStore } from './store.js';
import { voiceprintEnabled, voiceprintMatchKind, voiceprintMatchTimeLeft } from '../voiceprint/model.js';
import { collectChatVideoAudio, invalidChatVideo, prepareChatVideo } from './chat-video.js';

type Settings = Extract<FunAsrWorkflowConfig, { role: 'worker' }>;
type AckCapacity = { coordinator: AckNodePoolCoordinator; store: FunAsrNodePoolStore; settings: AckCpuComputeConfig };
type Capacity = { compute: FunAsrCompute; ackFallback?: AckCapacity; reportGpu?: () => Promise<void>; gpuCache?: ComputeStatusCache } | AckCapacity;
const remaining = (at: Date, databaseNow: Date) => Math.max(0, at.getTime() - databaseNow.getTime());
const retryMs = (attempts: number) => Math.min(60_000, 3000 * 2 ** Math.min(5, attempts));
const missingSourceCodes = new Set(['ENOENT', 'NoSuchKey', 'NoSuchVersion', 'PreconditionFailed']);

function sourceIsUnavailable(error: unknown) {
  if (!(error instanceof Error)) return false;
  const { code } = error as Error & { code?: string };
  return missingSourceCodes.has(code ?? error.name) || error.message === 'STORAGE_VERSION_MISMATCH';
}

export class FunAsrJobs implements ExternalTaskExecutor {
  private readonly allocations?: FunAsrAllocations;
  private readonly ack?: AckCapacity;
  private readonly gpuPool?: AcsFunAsrPool;
  private readonly fixedPool?: AcsFunAsrPool;
  private readonly tianlai?: TianlaiClient;

  constructor(private readonly pool: pg.Pool, private readonly config: Settings,
    private readonly capacity: Capacity, private readonly client: FunAsrClient,
    private readonly storage: StoragePort, private readonly storageDriver: string, private readonly storageBucket: string | undefined,
    private readonly store: FunAsrStore, private readonly billing: BillingService,
    private readonly logger?: FastifyBaseLogger) {
    if ('coordinator' in capacity) this.ack = capacity;
    else if (config.compute.provider !== 'ack-cpu') {
      this.allocations = new FunAsrAllocations(pool, capacity.compute, config.compute.provider, config.idleMs);
      if (config.compute.provider === 'acs' && config.maxComputePods !== undefined) {
        if (config.tianlai) this.tianlai = new TianlaiClient(config.tianlai);
        this.gpuPool = new AcsFunAsrPool(pool, capacity.compute, {
          tianlai: Boolean(this.tianlai),
          inventory: config.compute.options, maxPods: config.maxComputePods, idleMs: config.idleMs, waitMs: config.computeWaitMs,
          taskTimeoutMs: config.taskTimeoutMs, worldMaxWaitMs: config.worldMaxWaitMs, ack: capacity.ackFallback,
        }, logger, capacity.gpuCache);
      }
      if (config.compute.provider==='fixed' && config.worldMaxWaitMs!==undefined) {
        this.fixedPool = new AcsFunAsrPool(pool,capacity.compute,{fixed:true,maxPods:1,
          idleMs:config.idleMs,waitMs:config.computeWaitMs,taskTimeoutMs:config.taskTimeoutMs,
          worldMaxWaitMs:config.worldMaxWaitMs},logger);
      }
      this.ack = capacity.ackFallback;
    }
  }

  async collect(signal?: AbortSignal) {
    const report = 'compute' in this.capacity ? this.capacity.reportGpu : undefined;
    await Promise.all([this.collectCapacity(signal), collectChatVideoAudio(this.pool,this.storage,signal), report?.().catch(() => undefined)]);
  }

  private async collectCapacity(signal?: AbortSignal) {
    if (!this.gpuPool) return Promise.all([this.fixedPool?.collect(signal),this.allocations?.collect(signal), this.ack?.coordinator.collect(signal, Boolean(this.allocations))]);
    // A losing replica must not take the ACK lock for cloud I/O while the leader is admitting CPU work.
    let gpuState: Awaited<ReturnType<AcsFunAsrPool['collect']>> = undefined;
    try { gpuState = await this.gpuPool.collect(signal); }
    finally { if (gpuState !== 'follower') await this.ack?.coordinator.collect(signal, gpuState !== 'standby'); }
  }

  // Persisted execution deadlines are expressed in PostgreSQL time.
  private async databaseNow(): Promise<Date> {
    const {rows: [row]} = await this.pool.query<{now: Date}>('SELECT clock_timestamp() AS now');
    return row!.now;
  }

  private async remaining(at: Date) {
    return remaining(at, await this.databaseNow());
  }

  async fail(a: Attempt, code: string, retryable: boolean): Promise<boolean> {
    if (a.signal?.aborted) return false;
    const maxAge = this.config.computeWaitMs + this.config.taskTimeoutMs;
    const { rows: [job] } = await this.pool.query<Pick<FunAsrJob, 'gpu_recovered_at' | 'chat_audio_ready_at' | 'deadline_at' | 'world_article_id'> & { database_now: Date }>(
      'SELECT gpu_recovered_at,chat_audio_ready_at,deadline_at,world_article_id,clock_timestamp() AS database_now FROM funasr_jobs WHERE task_id=$1', [a.task.id]);
    if (job?.world_article_id && !job.deadline_at && retryable) return this.parkWorld(a,5000);
    const now = job?.database_now ?? await this.databaseNow();
    const left = job?.deadline_at ? remaining(job.deadline_at, now)
      : maxAge - Math.max(0, now.getTime() - gpuWaitStartedAt(job,a.task.created_at).getTime());
    return retryable && left > 0 ? this.defer(a, Math.min(5000, left), true) : this.finish(a, code);
  }

  async execute(a: Attempt): Promise<boolean> {
    const prepared = await transaction(this.pool, async tx => {
      const task = await lockOwnedAttemptTx(tx, a);
      if (!task) return;
      const job = await this.store.forTask(tx, task.id);
      const eligible = job.base_url || job.event_id ? true : await this.store.isCurrent(tx, task.user_id!, job);
      const needsAudioTrack = job.chat_media_kind === 'video' && !job.chat_audio_version;
      let cpuOnly = false;
      if (!job.world_article_id && !needsAudioTrack && !job.base_url && eligible && !task.cancel_requested_at && !job.allocation_id && this.allocations) {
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
      return { job, eligible, cpuOnly, needsAudioTrack, age: Math.max(0, job.database_now.getTime() - gpuWaitStartedAt(job,task.created_at).getTime()),
        cancelled: Boolean(task.cancel_requested_at),
        submissionUnknown: task.external_state === 'unknown' };
    });
    if (!prepared) return false;
    const { job, eligible, cpuOnly, needsAudioTrack, age, cancelled, submissionUnknown } = prepared;
    if (job.event_id) return job.finished_at ? this.finish(a) : this.settle(a, job);
    if (job.base_url === tianlaiUrl) {
      if (cancelled) return this.finish(a, 'FUNASR_ASSET_SUPERSEDED', true);
      return this.executeTianlai(a, job);
    }
    if (!job.base_url) {
      if (job.world_article_id && !cancelled) {
        const {rows:[item]} = await this.pool.query('SELECT revoked_at FROM world_ingest_items WHERE article_id=$1',[job.world_article_id]);
        if (item && !item.revoked_at) return this.parkWorld(a,0);
      }
      if (cancelled || !eligible) return this.finish(a, 'FUNASR_ASSET_SUPERSEDED', true);
      if (needsAudioTrack) {
        try {
          await prepareChatVideo(this.pool,this.storage,a,this.storageDriver,this.storageBucket);
          return this.defer(a, 0, false, undefined, 'queued');
        } catch (error) {
          if (a.signal?.aborted) return false;
          if (error instanceof DomainError) {
            if (error.code === 'CHAT_VIDEO_ATTEMPT_SUPERSEDED') return this.finish(a,'FUNASR_ASSET_SUPERSEDED',true);
            if (error.code === 'FUNASR_RESOURCE_UNAVAILABLE') return this.finish(a,error.code);
          }
          if (sourceIsUnavailable(error)) return this.finish(a,'FUNASR_RESOURCE_UNAVAILABLE');
          if (error instanceof Error && invalidChatVideo.has(error.message)) return this.finish(a,error.message);
          throw error;
        }
      }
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
      if (!job.allocation_id) return this.defer(a, Math.min(COMPUTE_READINESS_POLL_MS,this.config.computeWaitMs-age), false, undefined, 'queued');
      return this.provision(a, job.allocation_id, job.gpu_recovered_at !== null);
    }
    const left = remaining(job.deadline_at!, job.database_now);
    if (!left && (!job.remote_task_id || cancelled)) {
      // A Worker outage can outlast a reservation before the first upload.
      if (job.world_article_id && !cancelled && a.task.external_state==='none' && job.upload_attempts===0) {
        return this.parkWorld(a,0);
      }
      const recovered = !cancelled && submissionUnknown ? await this.recoverLostAcs(a, job) : undefined;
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
      if (job.world_article_id && this.fixedPool && !submissionUnknown && 'compute' in this.capacity) {
        const status = await this.capacity.compute.status(job.allocation_id!,a.signal);
        if (status.state!=='ready' || status.baseUrl!==job.base_url || status.device==='cpu')
          return this.parkWorld(a,COMPUTE_READINESS_POLL_MS);
      }
      if (this.gpuPool && job.allocation_id) {
        if (submissionUnknown && !await this.originalEndpoint(job, a.signal)) {
          return await this.recoverLostAcs(a, job) ?? this.defer(a, Math.min(left, 3000));
        }
        if (!submissionUnknown && (!await this.gpuPool.reserved(job.allocation_id, job.base_url) ||
          !await this.originalEndpoint(job, a.signal))) {
          return job.world_article_id ? this.parkWorld(a,COMPUTE_READINESS_POLL_MS) : this.requeueCompute(a, COMPUTE_READINESS_POLL_MS);
        }
      }
      return this.submit(a, job);
    }
    // A Worker can return after the deadline while the original endpoint still holds the result.
    // Both the delivery and the poll are scheduled on the database clock.
    const wait = Math.min(left, job.poll_wait_ms);
    return wait ? this.defer(a, wait) : this.poll(a, job);
  }

  private async executeTianlai(a: Attempt, job: Awaited<ReturnType<FunAsrStore['forTask']>>) {
    const left = remaining(job.deadline_at!, job.database_now);
    // CreateRecTask has no idempotency key. An interrupted submission must never be sent again.
    if (!this.tianlai) return this.fallbackToCompute(a, job, 'TIANLAI_DISABLED');
    if (!left) return this.fallbackToCompute(a, job, 'TIANLAI_TIMEOUT');
    if (!job.remote_task_id && job.upload_attempts) return this.fallbackToCompute(a, job, 'TIANLAI_SUBMISSION_UNKNOWN');
    if (!job.remote_task_id) return this.submitTianlai(a, job);
    if (job.poll_wait_ms) return this.defer(a, Math.min(left, job.poll_wait_ms));
    let result;
    try {
      const elapsed = Math.max(0, job.database_now.getTime() - job.gpu_accepted_at!.getTime()) / 1000;
      result = await this.tianlai.poll(job.remote_task_id, job.submission_id, elapsed);
    } catch (error) {
      if (a.signal?.aborted) return false;
      const errorCode = tianlaiErrorCode(error, 'TIANLAI_POLL_FAILED');
      if (error instanceof FunAsrError) return this.fallbackToCompute(a, job, 'TIANLAI_INVALID_RESULT');
      if (error instanceof TianlaiError || /^(AuthFailure|UnauthorizedOperation|InvalidParameter|InvalidParameterValue|MissingParameter)(\.|$)/u.test(errorCode)) {
        return this.fallbackToCompute(a, job, errorCode);
      }
      this.logger?.warn({ taskId: a.task.id, errorCode }, 'Tianlai poll failed');
      return this.deferPoll(a, job);
    }
    if (result === 'pending') return this.deferPoll(a, job);
    if (result === 'failed') return this.fallbackToCompute(a, job, 'TIANLAI_TASK_FAILED');
    return this.saveResult(a, result);
  }

  private async submitTianlai(a: Attempt, job: FunAsrJob) {
    const prepared = await transaction(this.pool, async tx => {
      const task = await lockOwnedAttemptTx(tx, a);
      if (!task) return;
      const current = await this.store.forTask(tx, task.id);
      if (task.cancel_requested_at || !await this.store.isCurrent(tx, task.user_id!, current)) return 'cancelled';
      const resource = await this.store.audioSource(tx, task.user_id!, current, this.storageDriver, this.storageBucket);
      if (!resource) return 'missing';
      if (current.upload_attempts || current.base_url !== tianlaiUrl || current.event_id) return;
      // A task may already have been assigned by an older Worker.
      const inputError = tianlaiInputError(Number(resource.size_bytes), resource.file_name);
      if (inputError) return inputError;
      await tx.query('UPDATE funasr_jobs SET upload_attempts=1 WHERE task_id=$1', [task.id]);
      await tx.query("UPDATE tasks SET external_state='unknown' WHERE id=$1", [task.id]);
      return resource;
    });
    if (!prepared) return false;
    if (prepared === 'cancelled') return this.finish(a, 'FUNASR_ASSET_SUPERSEDED', true);
    if (prepared === 'missing') return this.finish(a, 'FUNASR_RESOURCE_UNAVAILABLE');
    if (typeof prepared === 'string') return this.fallbackToCompute(a, job, prepared);
    const size = Number(prepared.size_bytes);
    let remoteId: string;
    try {
      const stream = await this.storage.read(prepared.object_key, undefined, prepared.object_version, a.signal);
      const audio = Buffer.alloc(size);
      let offset = 0;
      for await (const chunk of stream) {
        if (offset + chunk.length > size) throw new TianlaiError('TIANLAI_AUDIO_SIZE_MISMATCH');
        audio.set(chunk, offset);
        offset += chunk.length;
      }
      if (offset !== size) throw new TianlaiError('TIANLAI_AUDIO_SIZE_MISMATCH');
      a.signal?.throwIfAborted();
      remoteId = await this.tianlai!.submit(audio, job.submission_id);
    } catch (error) {
      if (a.signal?.aborted) return false;
      if (sourceIsUnavailable(error)) return this.finish(a, 'FUNASR_ORIGINAL_AUDIO_UNAVAILABLE');
      return this.fallbackToCompute(a, job, tianlaiErrorCode(error, 'TIANLAI_SUBMIT_FAILED'));
    }
    return this.defer(a, 1000, false, async tx => {
      await tx.query(`UPDATE funasr_jobs SET remote_task_id=$2,gpu_accepted_at=now(),
        poll_at=now()+interval '1 second' WHERE task_id=$1`, [a.task.id, remoteId]);
      await tx.query("UPDATE tasks SET external_state='submitted' WHERE id=$1", [a.task.id]);
    });
  }

  private async fallbackToCompute(a: Attempt, job: FunAsrJob, errorCode: string) {
    const result = await this.defer(a, 0, false, async (tx, current) => {
      if (current.event_id || current.submission_id !== job.submission_id || current.base_url !== tianlaiUrl) return;
      await tx.query(`UPDATE funasr_jobs SET submission_id=$2,base_url=NULL,remote_task_id=NULL,
        gpu_accepted_at=NULL,deadline_at=NULL,poll_at=NULL,poll_attempts=0,
        prior_upload_attempts=prior_upload_attempts+upload_attempts,upload_attempts=0,
        gpu_waiting_at=now(),tianlai_error_code=$3 WHERE task_id=$1`, [a.task.id, randomUUID(), errorCode]);
      await tx.query("UPDATE tasks SET external_state='none' WHERE id=$1", [a.task.id]);
    }, 'queued');
    this.logger?.warn({ taskId: a.task.id, errorCode }, 'Tianlai fallback to compute pool');
    this.gpuPool?.wake();
    return result;
  }

  private async waitForCompute(a: Attempt, delay: number) {
    const outcome = await transaction(this.pool, async tx => {
      const task = await lockOwnedAttemptTx(tx, a);
      if (!task) return 'stale';
      const current = await this.store.forTask(tx, task.id);
      if (current.gpu_waiting_at === null || current.ack_pool_key) {
        const audio = await this.store.audioSource(tx, task.user_id!, current, this.storageDriver, this.storageBucket, true);
        if (!audio) return 'missing';
        const duration = audio.duration_ms;
        const bytes = Number(audio.size_bytes);
        const inputError = this.tianlai ? tianlaiInputError(bytes, audio.file_name) : null;
        const seconds = typeof duration === 'number' && Number.isSafeInteger(duration) && duration > 0 && duration <= 21_600_000
          ? duration / 1000 : audio.generated_pcm ? (bytes - 44) / 32_000 : null;
        await tx.query(`UPDATE funasr_jobs SET allocation_id=NULL,ack_pool_key=NULL,callback_url=NULL,
          gpu_waiting_at=now(),gpu_enqueued_at=coalesce(gpu_enqueued_at,now()),gpu_audio_seconds=$2,
          tianlai_error_code=coalesce(tianlai_error_code,$3) WHERE task_id=$1`,
          [task.id, seconds !== null && seconds > 0 && seconds <= 21_600 ? seconds : null, inputError]);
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

  private async provision(a: Attempt, id: string, preferDefault: boolean) {
    if (!('compute' in this.capacity)) throw new Error('FUNASR_COMPUTE_CONFIGURATION_CHANGED');
    let status;
    try {
      await this.capacity.compute.start(id, a.signal, { preferDefault });
      status = await this.capacity.compute.status(id, a.signal);
    } catch (error) {
      if (a.signal?.aborted) return false;
      if (error instanceof Error && error.message === 'FUNASR_COMPUTE_CONFIGURATION_CHANGED') {
        return this.replaceAllocation(a, id);
      }
      return this.defer(a, 5000);
    }
    if (status.state !== 'ready') {
      if (status.state === 'starting') return this.defer(a, COMPUTE_READINESS_POLL_MS);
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
    return admitted ? this.submit(a, admitted) : this.defer(a, COMPUTE_READINESS_POLL_MS, false, undefined, 'queued');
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
      if (job.gpu_enqueued_at !== null && a.task.external_state === 'none') return this.requeueCompute(a, COMPUTE_READINESS_POLL_MS);
      return this.defer(a, COMPUTE_READINESS_POLL_MS);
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
      if (!replay && !await this.store.isCurrent(tx,task.user_id!,current)) {
        if (!current.world_article_id) return {state:'superseded'} as const;
        const {rows:[item]} = await tx.query('SELECT revoked_at FROM world_ingest_items WHERE article_id=$1',[current.world_article_id]);
        return item && !item.revoked_at ? {state:'paused'} as const : {state:'superseded'} as const;
      }
      const resource = await this.store.audioSource(tx,task.user_id!,current,this.storageDriver,this.storageBucket);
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
    if (prepared.state === 'paused') return this.parkWorld(a,0);
    if (prepared.state === 'replay_unavailable') return this.defer(a, retryMs(job.upload_attempts));
    if (prepared.state === 'unavailable') return this.finish(a, 'FUNASR_RESOURCE_UNAVAILABLE');
    const { resource } = prepared;
    const started = performance.now();
    const timing = { taskId: a.task.id, provider: job.ack_pool_key ? 'ack-cpu' : this.config.compute.provider,
      attempt: job.upload_attempts + 1, replay: prepared.replay };
    this.logger?.info({ ...timing, ageMs: Date.now() - a.task.created_at.getTime() }, 'FunASR upload started');
    let response;
    let openingSource = true;
    try {
      const body = await this.storage.read(resource.object_key, undefined, resource.object_version, a.signal);
      openingSource = false;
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
      if (openingSource && !prepared.replay) {
        if (sourceIsUnavailable(error)) return this.finish(a, 'FUNASR_ORIGINAL_AUDIO_UNAVAILABLE');
        // No POST was made. Release a public reservation during OSS backoff.
        if (job.world_article_id) return this.parkWorld(a, retryMs(job.prior_upload_attempts));
        // Opening the stream failed before POST. An error while streaming the
        // request, or an earlier POST with no receipt, remains uncertain.
        const left = await this.remaining(job.deadline_at!);
        const delay = !job.ack_pool_key && job.upload_attempts >= 3 ? left : Math.min(left, retryMs(job.upload_attempts));
        return this.defer(a, delay, false, async (tx, current) => {
          if (!current.event_id) await tx.query("UPDATE tasks SET external_state='none' WHERE id=$1", [a.task.id]);
        });
      }
      if (error instanceof FunAsrError && error.status === 429) {
        const delay = job.ack_pool_key ? Math.max(retryMs(job.upload_attempts), error.retryAfterMs ?? 0)
          : Math.max(1000, error.retryAfterMs ?? retryMs(job.upload_attempts));
        if (prepared.replay) return this.defer(a, Math.min(delay, await this.remaining(job.deadline_at!)));
        if (job.ack_pool_key && job.gpu_enqueued_at === null) return this.requeueCompute(a, delay);
        if (job.world_article_id) return this.parkWorld(a,Math.max(delay,retryMs(job.prior_upload_attempts)));
        const admissionEnd = gpuWaitStartedAt(job,a.task.created_at).getTime() + this.config.computeWaitMs;
        const now = await this.databaseNow();
        return this.requeueCompute(a, Math.min(delay, Math.max(0, admissionEnd - now.getTime())));
      }
      if (error instanceof FunAsrError && !error.retryable && !prepared.replay) return this.finish(a, error.code);
      if (job.ack_pool_key) return this.defer(a, retryMs(job.upload_attempts));
      if (error instanceof FunAsrError && error.retryable) {
        const recovered = await this.recoverLostAcs(a, job);
        if (recovered !== undefined) return recovered;
      }
      if (prepared.replay && job.upload_attempts >= 3) {
        return this.defer(a, await this.remaining(job.deadline_at!));
      }
      return this.defer(a, retryMs(job.upload_attempts));
    }
    this.logger?.info({ ...timing, elapsedMs: Math.round(performance.now() - started),
      ageMs: Date.now() - a.task.created_at.getTime() }, 'FunASR upload accepted');
    return this.defer(a, this.config.callbackWaitMs, false, async (tx, current) => {
      if (current.remote_task_id && current.remote_task_id !== response.taskId) throw new Error('FUNASR_SUBMISSION_RECEIPT_CONFLICT');
      await tx.query(`UPDATE funasr_jobs SET remote_task_id=$2,poll_at=now()+$3*interval '1 millisecond',
        gpu_accepted_at=CASE WHEN remote_task_id IS NULL THEN now() ELSE gpu_accepted_at END,
        deadline_at=CASE WHEN event_id IS NULL AND remote_task_id IS NULL
          THEN now()+$4*interval '1 millisecond' ELSE deadline_at END WHERE task_id=$1`,
        [a.task.id, response.taskId, this.config.callbackWaitMs, this.config.taskTimeoutMs]);
      await tx.query("UPDATE tasks SET external_state='submitted' WHERE id=$1", [a.task.id]);
    });
  }

  private async parkWorld(a:Attempt, delay:number) {
    const parked = await transaction(this.pool,async tx=>{
      // Withdrawal locks the article before its tasks. Serialize re-parking in
      // that order so the last withdrawal scan cannot miss a new parked task.
      const {rows:[item]} = await tx.query(`SELECT i.revoked_at FROM world_ingest_items i JOIN funasr_jobs j
        ON j.world_article_id=i.article_id WHERE j.task_id=$1 FOR SHARE OF i`,[a.task.id]);
      const task = await lockOwnedAttemptTx(tx,a);
      if (!task) return false;
      const job = await this.store.forTask(tx,task.id);
      if (job.event_id || job.remote_task_id || task.cancel_requested_at) {
        await deferTaskAttemptTx(tx,task,a,0);
        return true;
      }
      await tx.query(`UPDATE funasr_jobs SET allocation_id=NULL,base_url=NULL,deadline_at=NULL,callback_url=NULL,
        prior_upload_attempts=prior_upload_attempts+upload_attempts,upload_attempts=0,
        gpu_waiting_at=now()+$2*interval '1 millisecond' WHERE task_id=$1`,[task.id,delay]);
      await tx.query("UPDATE tasks SET external_state='none' WHERE id=$1",[task.id]);
      await deferTaskAttemptTx(tx,task,a,item && !item.revoked_at ? null : 0,'queued');
      return true;
    });
    a.stepOutcome=parked ? 'deferred' : 'stale';
    return false;
  }

  // A failed preflight or a definite 429 can release the slot. An unknown POST cannot.
  private requeueCompute(a: Attempt, delay: number) {
    return this.defer(a, delay, false, async (tx, current) => {
      if (current.event_id || current.remote_task_id) return;
      if (current.gpu_enqueued_at || (this.gpuPool && current.allocation_id)) {
        await tx.query(`UPDATE funasr_jobs SET allocation_id=NULL,ack_pool_key=NULL,base_url=NULL,deadline_at=NULL,callback_url=NULL,
          gpu_enqueued_at=coalesce(gpu_enqueued_at,now()),
          gpu_waiting_at=now()+$2*interval '1 millisecond' WHERE task_id=$1`, [a.task.id, delay]);
      } else {
        await tx.query(`UPDATE funasr_jobs SET ack_pool_key=CASE WHEN $2 THEN ack_pool_key ELSE NULL END,
          base_url=NULL,deadline_at=NULL WHERE task_id=$1`, [a.task.id, Boolean(this.allocations && this.ack)]);
      }
      await tx.query("UPDATE tasks SET external_state='none' WHERE id=$1", [a.task.id]);
    }, 'queued');
  }

  private async poll(a: Attempt, job: FunAsrJob) {
    if (!await this.originalEndpoint(job, a.signal)) {
      return await this.recoverLostAcs(a, job) ?? this.deferPoll(a, job);
    }
    let result;
    try { result = await this.client.result(job.base_url!, job.remote_task_id!, a.signal); }
    catch (error) {
      if (a.signal?.aborted) return false;
      if (error instanceof FunAsrError && !error.retryable && !job.ack_pool_key) return this.finish(a, error.code);
      return await this.recoverLostAcs(a, job) ?? this.deferPoll(a, job);
    }
    if (result.state === 'pending') return this.deferPoll(a, job);
    if (result.state === 'consumed') {
      // Re-read under the same task lock as the signed callback. If the local
      // event is absent, record a distinct failure and never replay a known-consumed task.
      return this.finish(a, job.ack_pool_key ? 'FUNASR_DELIVERY_RECONCILIATION_REQUIRED' : 'FUNASR_RESULT_CONSUMED');
    }
    if (result.state === 'missing') {
      if (!job.ack_pool_key) {
        if (this.config.compute.provider !== 'acs') return this.finish(a, 'FUNASR_REMOTE_TASK_LOST');
        return await this.recoverLostAcs(a, job) ?? this.deferPoll(a, job);
      }
      if (!await this.cpuReady(job.base_url!, a.signal)) return this.deferPoll(a, job);
      return this.handleLostTask(a, job);
    }
    return this.saveResult(a, result.event);
  }

  private async saveResult(a: Attempt, receipt: FunAsrEvent) {
    const saved = await transaction(this.pool, async tx => {
      const task = await lockOwnedAttemptTx(tx, a);
      if (!task) return;
      const current = await this.store.forTask(tx, task.id);
      const inserted = await this.store.record(tx, task, current, receipt, 'poll');
      // A racing callback may have committed first. Keep its delivery mode in that case.
      return inserted ? { ...current, event_id: receipt.eventId, delivery: 'poll' as const } : current;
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
    if (job.gpu_recovered_at) return this.finish(a, 'FUNASR_REMOTE_TASK_LOST');
    // Detach the lost process and fence its callbacks in the same transaction.
    return this.defer(a, 0, false, async (tx, current) => {
      if (current.event_id || current.submission_id !== job.submission_id || current.remote_task_id !== job.remote_task_id) return;
      if (current.allocation_id) await this.allocations!.retire(current.allocation_id, tx, true);
      await tx.query(`UPDATE funasr_jobs SET submission_id=$2,callback_url=NULL,remote_task_id=NULL,poll_at=NULL,
        poll_attempts=0,prior_upload_attempts=prior_upload_attempts+upload_attempts,upload_attempts=0,
        deadline_at=NULL,gpu_accepted_at=NULL,gpu_waiting_at=NULL,
        gpu_recovered_at=now(),allocation_id=NULL,
        ack_pool_key=CASE WHEN $3 AND gpu_enqueued_at IS NULL THEN ack_pool_key ELSE NULL END,base_url=NULL WHERE task_id=$1`,
      [a.task.id, randomUUID(), Boolean(this.allocations && this.ack)]);
      await tx.query("UPDATE tasks SET external_state='none' WHERE id=$1", [a.task.id]);
    }, 'queued');
  }

  private async deferPoll(a: Attempt, job: FunAsrJob) {
    const left = await this.remaining(job.deadline_at!);
    if (!left && job.base_url === tianlaiUrl) return this.fallbackToCompute(a, job, 'TIANLAI_TIMEOUT');
    if (!left) return this.finish(a, 'FUNASR_TASK_TIMEOUT');
    const delay = Math.min(left, retryMs(job.poll_attempts));
    return this.defer(a, delay, false, async tx => {
      await tx.query(`UPDATE funasr_jobs SET poll_attempts=poll_attempts+1,poll_at=now()+$2*interval '1 millisecond'
        WHERE task_id=$1`, [a.task.id, delay]);
    });
  }

  private async settle(a: Attempt, job: FunAsrJob) {
    // HTTP pull never consumes on read. ACK only after the receipt transaction has committed.
    if (job.base_url !== tianlaiUrl && (job.ack_pool_key || job.delivery === 'poll')) {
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

  private async deferAck(a: Attempt, job: FunAsrJob) {
    const left = await this.remaining(job.deadline_at!);
    if (!left) return this.finish(a);
    const deferred = await transaction(this.pool, async tx => {
      const task = await lockOwnedAttemptTx(tx, a);
      if (!task) return false;
      const match = task.user_id ? await this.lockVoiceprintMatch(tx, task) : undefined;
      const current = await this.store.forTask(tx, task.id);
      // Keep the matched transcript publishable even if ASR's consumption ACK is unavailable.
      const matchWait = await this.settleVoiceprints(tx, task, current, match);
      await tx.query('UPDATE funasr_jobs SET poll_attempts=poll_attempts+1 WHERE task_id=$1', [a.task.id]);
      await deferTaskAttemptTx(tx, task, a, Math.min(left, retryMs(job.poll_attempts), matchWait ?? Infinity));
      return true;
    });
    a.stepOutcome = deferred ? 'deferred' : 'stale';
    return false;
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

  private async lockVoiceprintMatch(tx: pg.PoolClient, task: TaskRow) {
    // The matching worker locks its own row before touching the ASR receipt.
    return (await tx.query<TaskRow>(`SELECT * FROM tasks WHERE kind=$1 AND external_reference=$2
      AND user_id=$3 FOR UPDATE`, [voiceprintMatchKind, task.id, task.user_id])).rows[0];
  }

  private async settleVoiceprints(tx: pg.PoolClient, task: TaskRow, job: Awaited<ReturnType<FunAsrStore['forTask']>>, match?: TaskRow) {
    if (match && !terminal(match.state)) {
      const left = voiceprintMatchTimeLeft(match.created_at, job.database_now);
      if (left > 0 && !task.cancel_requested_at && (job.asset_applied || await this.store.isCurrent(tx,task.user_id!,job))
        && await voiceprintEnabled(tx,task.user_id!)) return Math.min(left, 2000);
      // Expire the whole round, including undispatched and retrying matches. The
      // terminal version fences in-flight inference while retaining committed links.
      await tx.query(`UPDATE task_attempts SET state='abandoned',error_code=$3,finished_at=now()
        WHERE task_id=$1 AND attempt_no=$2 AND state='running'`, [match.id,match.attempt_no,left ? null : 'VOICEPRINT_MATCH_TIMEOUT']);
      await finalizeBusinessFailureTx(tx, match, left ? {state:'cancelled'}
        : {state:'failed',errorCode:'VOICEPRINT_MATCH_TIMEOUT',retryable:false});
    }
    if (job.asset_id !== null && job.has_transcript && !job.asset_applied) {
      job.asset_applied = await this.store.publishVoiceprintTranscript(tx,task,job);
    }
  }

  private async finish(a: Attempt, failure?: string, superseded = false) {
    if (a.signal?.aborted) return false;
    const outcome = await transaction(this.pool, async tx => {
      const task = await lockOwnedAttemptTx(tx, a);
      if (!task) return 'stale';
      const match = task.user_id ? await this.lockVoiceprintMatch(tx, task) : undefined;
      const job = await this.store.forTask(tx, task.id);
      if (!job.event_id && job.asset_id !== null) {
        await this.store.assets.finishAudioTranscription(tx, { userId: task.user_id!, traceId: task.trace_id },
          { ...assetInput(job), text: null });
      }
      await tx.query("UPDATE tasks SET external_state='none' WHERE id=$1", [task.id]);
      const matchWait = await this.settleVoiceprints(tx,task,job,match);
      if (matchWait !== undefined) {
        // Release ASR compute as soon as its receipt is settled. The public task
        // remains a durable continuation until the optional matching round closes.
        await tx.query('UPDATE funasr_jobs SET finished_at=coalesce(finished_at,now()) WHERE task_id=$1', [task.id]);
        await deferTaskAttemptTx(tx,task,a,matchWait);
        return 'deferred';
      }
      if (job.world_article_id) {
        const {rows:[item]} = await tx.query('SELECT revoked_at FROM world_ingest_items WHERE article_id=$1',[job.world_article_id]);
        const cancelled = superseded || !item || !!item.revoked_at || !!task.cancel_requested_at;
        const errorCode = job.has_transcript ? null : job.error_code ?? failure ?? 'FUNASR_RESULT_MISSING';
        const {rows:[result]} = await tx.query<{text:string|null}>(`UPDATE funasr_jobs SET finished_at=now(),
          gpu_waiting_at=NULL,error_code=coalesce($2,error_code) WHERE task_id=$1 RETURNING transcript->>'text' AS text`,[task.id,errorCode]);
        if (!cancelled && !errorCode) {
          const text = result!.text ?? '';
          await finalizeTaskTx(tx,task,{state:'succeeded',resultId:randomUUID(),
            result:{digest:hash(text),byteCount:Buffer.byteLength(text)}});
        } else {
          await tx.query('UPDATE task_attempts SET state=$3,error_code=$4,finished_at=now() WHERE task_id=$1 AND attempt_no=$2',
            [task.id,a.attempt,cancelled ? 'cancelled' : 'failed',errorCode]);
          await finalizeTaskTx(tx,{...task,external_state:'none'},cancelled
            ? {state:'cancelled'} : {state:'failed',errorCode:errorCode!,retryable:false});
        }
        return 'recorded';
      }
      const abandoned = job.asset_id === null && (Boolean(task.cancel_requested_at) || !await this.store.isCurrent(tx,task.user_id!,job));
      const success = job.has_transcript && !abandoned && (job.asset_id === null || job.asset_applied);
      const cancelled = !success && (superseded || abandoned || Boolean(task.cancel_requested_at)
        || Boolean(job.asset_id !== null && job.event_id && !job.asset_applied));
      const errorCode = success || cancelled ? null : job.error_code ?? failure ?? 'FUNASR_RESULT_MISSING';
      let text: string | null = null;
      if (abandoned && job.event_id) {
        // Cancellation may race a receipt already written by the API. Drop unpublished text and
        // retain the explicit receipt outcome for both duplicate callbacks and rolling upgrades.
        await tx.query(`UPDATE funasr_jobs SET finished_at=now(),error_code='FUNASR_ASSET_SUPERSEDED',
          transcript=NULL,segment_count=NULL,speaker_ids='{}' WHERE task_id=$1`,[task.id]);
        if (job.chat_media_kind !== null) await tx.query(`UPDATE chat_attachment_contents
          SET content_text=NULL WHERE task_id=$1`,[task.id]);
      } else {
        const result = await tx.query<{ text: string | null }>(`UPDATE funasr_jobs SET finished_at=coalesce(finished_at,now()),error_code=$2
          WHERE task_id=$1 RETURNING CASE WHEN chat_media_kind IS NULL THEN transcript->>'text'
          ELSE (SELECT c.content_text FROM chat_attachment_contents c WHERE c.task_id=funasr_jobs.task_id) END AS text`, [task.id,errorCode]);
        text = result.rows[0]!.text;
      }
      if (success) {
        if (text === null) throw new Error('FUNASR_RESULT_MISSING');
        await finalizeBusinessSuccessTx(tx, task, { state: 'succeeded', resultId: randomUUID(),
          result: { digest: hash(text), byteCount: Buffer.byteLength(text) } }, async () => {
          if (task.reservation_id) await this.billing.commitReservationTx(tx, task.reservation_id, { userId: task.user_id, taskId: task.id });
        });
      } else {
        await tx.query('UPDATE task_attempts SET state=$3,error_code=$4,finished_at=now() WHERE task_id=$1 AND attempt_no=$2',
          [task.id, a.attempt, cancelled ? 'cancelled' : 'failed', errorCode]);
        await finalizeBusinessFailureTx(tx, { ...task, external_state: 'none' }, cancelled
          ? { state: 'cancelled' } : { state: 'failed', errorCode: errorCode!, retryable: false });
      }
      return 'recorded';
    });
    a.stepOutcome = outcome;
    return outcome === 'recorded';
  }
}
