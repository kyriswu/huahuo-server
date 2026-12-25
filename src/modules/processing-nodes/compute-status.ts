import { Value } from '@sinclair/typebox/value';
import type { Redis } from 'ioredis';
import { AcsComputeStatusSchema, ComputeStatusSchema, type AcsComputeStatus, type ComputeStatus } from '../../contracts/compute-status.js';
import type { AckNodePoolSnapshot } from '../../integrations/funasr-compute/ack-node-pool.js';
import type { AckNodePoolState } from './ack-pool-store.js';

const statusTtlSeconds = 60;

export class ComputeStatusCache {
  private readonly key: string;
  private readonly gpuKey: string;
  private readonly gpuDemandKey: string;

  constructor(queuePrefix: string, private readonly redis?: Pick<Redis, 'get' | 'set'>, workload: 'asr' | 'document-parser' = 'asr') {
    this.key = `${queuePrefix}:${workload}:compute-status:v1`;
    this.gpuKey = `${queuePrefix}:${workload}:acs-status:v1`;
    this.gpuDemandKey = `${queuePrefix}:${workload}:acs-demand:v1`;
  }

  async readGpuDemand() {
    return this.redis?.get(this.gpuDemandKey).catch(() => undefined);
  }

  async publishGpuDemand(token: string) {
    await this.redis?.set(this.gpuDemandKey, token, 'EX', statusTtlSeconds).catch(() => undefined);
  }

  async readGpu(): Promise<AcsComputeStatus | null> {
    const raw = await this.redis?.get(this.gpuKey);
    if (!raw) return null;
    const status: unknown = JSON.parse(raw);
    if (!Value.Check(AcsComputeStatusSchema, status)) throw new Error('ASR_ACS_STATUS_INVALID');
    if (Math.abs(Date.now() - status.observedAt) > statusTtlSeconds * 1000) return null;
    return status;
  }

  async publishGpu(status: AcsComputeStatus): Promise<void> {
    await this.redis?.set(this.gpuKey, JSON.stringify(status), 'EX', statusTtlSeconds).catch(() => undefined);
  }

  async read(): Promise<ComputeStatus | null> {
    const raw = await this.redis?.get(this.key);
    if (!raw) return null;
    const status: unknown = JSON.parse(raw);
    if (!Value.Check(ComputeStatusSchema, status)) throw new Error('ASR_COMPUTE_STATUS_INVALID');
    return status;
  }

  async publish(status: ComputeStatus): Promise<void> {
    // This snapshot is only for the admin view. Cache failures must not affect reconciliation.
    await this.redis?.set(this.key, JSON.stringify(status), 'EX', statusTtlSeconds).catch(() => undefined);
  }
}

export interface AckComputeObservation {
  pool: AckNodePoolSnapshot | null;
  coordination: AckNodePoolState;
  counts: { queued: number; active: number };
  observedAt: number;
}

type AckTarget = Omit<Extract<ComputeStatus['target'], { kind: 'ack-node-pool' }>, 'name'>;

function ackState({ pool, coordination, counts, observedAt }: AckComputeObservation, startupTimeoutMs: number): ComputeStatus['state'] {
  if (!pool) return 'observation_unavailable';
  if (coordination.desiredOperation === 0 || coordination.documentRemoval && !coordination.documentReadiness) {
    const elapsed = observedAt - coordination.operationAt!.getTime();
    return elapsed >= startupTimeoutMs ? 'release_timeout' : 'releasing';
  }
  const settled = pool.state === 'active' && pool.totalNodes === pool.desiredSize;
  if (coordination.desiredOperation === null && pool.desiredSize === 0) {
    if (pool.totalNodes > 0 || pool.state === 'removing') return 'releasing';
    return !settled || counts.queued || counts.active ? 'waiting_for_capacity' : 'standby';
  }
  if (coordination.readyAt && pool.totalNodes > 0 && (settled || coordination.documentReadiness)) {
    if (counts.active) return 'working';
    return counts.queued ? 'ready' : 'idle';
  }
  if (coordination.startupTimedOut) return 'startup_timeout';
  if (coordination.desiredOperation === 1 && !coordination.operationAccepted && pool.desiredSize === 0) return 'request_unconfirmed';
  return settled && pool.totalNodes > 0 ? 'warming_up' : 'provisioning';
}

// Keep the configured idle budget in node-seconds. Partial removal uses
// exact instance IDs, while a generic count reduction is only safe at zero work.
export function ackIdleMs(idleMs: number, nodes: number) {
  return Math.ceil(idleMs / Math.max(1, nodes));
}

export function ackComputeStatus(target: AckTarget, observation: AckComputeObservation,
  options: { idleMs: number; startupTimeoutMs: number; submissionConcurrency?: number }): ComputeStatus {
  const { pool, coordination, counts, observedAt } = observation;
  const state = ackState(observation, options.startupTimeoutMs);
  const ready = state === 'ready' || state === 'working' || state === 'idle';
  return {
    target: { ...target, name: pool?.name ?? null }, state, ...counts, observedAt,
    nodes: pool ? { actual: pool.totalNodes, desired: pool.desiredSize } : null,
    submissionSlots: ready && coordination.maxConcurrency !== null
      ? Math.min(coordination.maxConcurrency, options.submissionConcurrency ?? Infinity) : null,
    releaseEligibleAt: state === 'idle' && coordination.idleSince
      ? coordination.idleSince.getTime() + ackIdleMs(options.idleMs, pool?.totalNodes ?? 1) : null,
  };
}
