export type FunAsrDevice = 'cuda:0' | 'cpu';
export interface FunAsrPodStartup {
  podName: string;
  startedAt?: Date;
  containerStartedAt?: Date;
  readyAt: Date;
}

export type FunComputeStatus =
  | { state: 'missing' | 'starting' | 'failed' | 'releasing' }
  | { state: 'ready'; baseUrl: string; slots?: number; expiresAt?: Date; bestEffort?: boolean;
      device?: FunAsrDevice; candidate?: AcsGpuCandidate; startup?: FunAsrPodStartup };
export type FunAsrComputeRelease = 'released' | 'releasing';

export interface FunAsrCompute {
  /** Use one persisted allocation ID per activation attempt. A confirmed loss can begin in the default tier. */
  start(allocationId: string, signal?: AbortSignal, options?: { preferDefault?: boolean; gpuOnly?: boolean }): Promise<void>;
  /** Check readiness and advance to the next eligible batch. Poll while starting or releasing. */
  status(allocationId: string, signal?: AbortSignal): Promise<FunComputeStatus>;
  /** Read-only confirmation that no live Pod remains in a previously admitted allocation. */
  selectedPodGone?(allocationId: string, signal?: AbortSignal): Promise<boolean>;
  /** Confirm the original selected process still owns the endpoint before a retry or result read. */
  selectedEndpointMatches?(allocationId: string, baseUrl: string, signal?: AbortSignal): Promise<boolean>;
  /** Request release. Repeat with the same ID while cleanup is in progress. */
  release(allocationId: string, signal?: AbortSignal): Promise<FunAsrComputeRelease>;
}

export interface AcsGpuCandidate {
  model: string;
  zone: string;
  driver: string;
  qos?: 'default' | 'best-effort';
  resources?: { cpu: number; memoryGiB: number };
  inference?: { workers: number; cpuThreads: number; nanoBatchSize?: number };
}

export const defaultAcsGpuHostResources = { cpu: 4, memoryGiB: 15 } as const;
export const maxAcsGpuHardwareCandidates = 10;

export interface AcsGpuBatchPlan {
  candidates: readonly AcsGpuCandidate[];
  batchSize: number;
}

export interface AcsFunAsrOptions extends AcsGpuBatchPlan {
  namespace: string;
  environment?: string;
  image: string;
  cpuImage?: string;
  gpuScheduleTimeoutSeconds: number;
  apiSecretName: string;
  imagePullSecretName: string;
  callbackOrigin?: string;
  podCidrs: readonly string[];
  legacyBatch?: AcsGpuBatchPlan;
  gpuWorkerLimit?: number;
  startupTimeoutSeconds: number;
  lifetimeSeconds: number;
}

export class FunAsrComputeError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'FunAsrComputeError';
  }
}

export function validateAllocationId(id: string): void {
  if (typeof id !== 'string' || id.length > 256 || !id.trim()) {
    throw new FunAsrComputeError('FUNASR_COMPUTE_ALLOCATION_ID_INVALID');
  }
}
