import { createHash, randomUUID } from 'node:crypto';
import { BlockList, isIP } from 'node:net';
import { COMPUTE_READINESS_POLL_MS } from '../../lib/compute-readiness.js';
import { readNanoCapacity } from './health.js';
import { KubernetesApiError, type KubernetesRequest, type KubernetesTransport } from './kubernetes.js';
import { defaultAcsGpuHostResources, FunAsrComputeError, maxAcsGpuHardwareCandidates, validateAllocationId,
  type AcsFunAsrOptions, type AcsGpuCandidate,
  type FunAsrCompute, type FunAsrComputeRelease, type FunAsrDevice, type FunAsrPodStartup, type FunComputeStatus } from './types.js';

const ownerLabel = 'app.kubernetes.io/managed-by';
const owner = 'huahuo-funasr-compute';
const allocationLabel = 'huahuo.app/funasr-allocation';
const environmentLabel = 'huahuo.app/environment';
const port = 8000;
const cpuHostResources = { cpu: 4, memoryGiB: 16 };

type JsonObject = Record<string, unknown>;
type Phase = 'submitting' | 'active' | 'batch_releasing' | 'selected' | 'failed' | 'releasing';
type Reference = { name: string; uid: string };
type Allocation = Reference & {
  resourceVersion: string;
  phase: Phase;
  attempt: string;
  fingerprint: string;
  startupDeadline: number;
  submissionComplete: boolean;
  candidateCount: number;
  batchOffset: number;
  jobUids: string[];
  jobUid?: string;
  podUid?: string;
};
type Candidate = AcsGpuCandidate | { cpuImage: string };
type BatchPlan = { candidates: readonly Candidate[]; batchSize: number };
type Job = Reference & { terminal: boolean; deleting: boolean; expiresAt?: Date; bestEffort?: boolean; device: FunAsrDevice };
type Pod = Reference & { jobUid: string; scheduled: boolean; ready: boolean; terminal: boolean;
  ip?: string; startup?: FunAsrPodStartup };
type Snapshot = { jobs: Job[]; pods: Pod[] };
type Probe = (...args: Parameters<typeof readNanoCapacity>) => Promise<number | boolean | null>;

function object(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
}

function items(value: unknown): JsonObject[] {
  const { items } = object(value);
  if (!Array.isArray(items)) throw new FunAsrComputeError('FUNASR_COMPUTE_KUBERNETES_RESPONSE_INVALID');
  return items.map(object);
}

function reference(value: unknown): Reference {
  const { name, uid } = object(value);
  if (typeof name !== 'string' || !name || typeof uid !== 'string' || !uid) {
    throw new FunAsrComputeError('FUNASR_COMPUTE_KUBERNETES_RESPONSE_INVALID');
  }
  return { name, uid };
}

function condition(status: JsonObject, ...types: string[]): boolean {
  return Array.isArray(status.conditions) && status.conditions.some(entry => {
    const item = object(entry);
    return typeof item.type === 'string' && types.includes(item.type) && item.status === 'True';
  });
}

function podStartup(status: JsonObject, podName: string): FunAsrPodStartup | undefined {
  const timestamp = (value: unknown) => {
    const time = typeof value === 'string' ? Date.parse(value) : NaN;
    return Number.isFinite(time) ? new Date(time) : undefined;
  };
  const ready = Array.isArray(status.conditions) && status.conditions.map(object)
    .find(entry => entry.type === 'Ready' && entry.status === 'True');
  const readyAt = ready ? timestamp(ready.lastTransitionTime) : undefined;
  if (!readyAt) return;
  const container = Array.isArray(status.containerStatuses) && status.containerStatuses.map(object)
    .find(entry => entry.name === 'funasr');
  return {podName,readyAt,startedAt:timestamp(status.startTime),
    containerStartedAt:container ? timestamp(object(object(container.state).running).startedAt) : undefined};
}

function owners(metadata: JsonObject): JsonObject[] {
  return Array.isArray(metadata.ownerReferences) ? metadata.ownerReferences.map(object) : [];
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function allocationName(id: string): string {
  validateAllocationId(id);
  return 'funasr-' + hash(id).slice(0, 32);
}

function labels(name: string) {
  return { [ownerLabel]: owner, [allocationLabel]: name };
}

function belongs(metadata: JsonObject, name: string): boolean {
  const marked = object(metadata.labels);
  return marked[ownerLabel] === owner && marked[allocationLabel] === name;
}

function uncertainWrite(error: unknown): boolean {
  return error instanceof KubernetesApiError
    && (error.status === undefined || error.status >= 500 || [408, 409, 429].includes(error.status));
}

function allocation(value: unknown, name: string): Allocation {
  const { metadata: rawMetadata, data: rawData } = object(value);
  const metadata = object(rawMetadata);
  const ref = reference(metadata);
  const { phase, fingerprint, startupDeadline, attempt, submissionComplete, candidateCount,
    batchOffset = '0', jobUids, jobUid, podUid } = object(rawData);
  const version = metadata.resourceVersion;
  if (ref.name !== name || !belongs(metadata, name) || typeof version !== 'string'
      || (phase !== 'submitting' && phase !== 'active' && phase !== 'batch_releasing'
        && phase !== 'selected' && phase !== 'failed' && phase !== 'releasing')
      || typeof fingerprint !== 'string' || typeof attempt !== 'string' || typeof jobUids !== 'string'
      || (submissionComplete !== 'true' && submissionComplete !== 'false')
      || (phase === 'batch_releasing' && submissionComplete !== 'true')
      || typeof candidateCount !== 'string' || !/^[1-9]\d?$/u.test(candidateCount) || Number(candidateCount) > 2 * maxAcsGpuHardwareCandidates + 1
      || typeof batchOffset !== 'string' || !/^(?:0|[1-9]\d?)$/u.test(batchOffset) || Number(batchOffset) >= Number(candidateCount)
      || typeof startupDeadline !== 'string' || !Number.isSafeInteger(Number(startupDeadline))) {
    throw new FunAsrComputeError('FUNASR_COMPUTE_ALLOCATION_CONFLICT');
  }
  let uids: unknown;
  try { uids = JSON.parse(jobUids); }
  catch { throw new FunAsrComputeError('FUNASR_COMPUTE_ALLOCATION_CONFLICT'); }
  if (!Array.isArray(uids) || !uids.every(uid => typeof uid === 'string')
      || (phase === 'selected' && (typeof jobUid !== 'string' || typeof podUid !== 'string' || !uids.includes(jobUid)))) {
    throw new FunAsrComputeError('FUNASR_COMPUTE_ALLOCATION_CONFLICT');
  }
  return { ...ref, resourceVersion: version, phase, attempt, fingerprint, startupDeadline: Number(startupDeadline),
    submissionComplete: submissionComplete === 'true', candidateCount: Number(candidateCount), batchOffset: Number(batchOffset),
    jobUids: uids, jobUid: typeof jobUid === 'string' ? jobUid : undefined,
    podUid: typeof podUid === 'string' ? podUid : undefined };
}

function planFingerprint(options: AcsFunAsrOptions, plan: BatchPlan): string {
  const candidates = plan.candidates.map(candidate => {
    if ('cpuImage' in candidate) return ['cpu', candidate.cpuImage];
    const identity: (string | number)[] = [candidate.model, candidate.zone, candidate.driver];
    const { cpu, memoryGiB } = candidate.resources ?? defaultAcsGpuHostResources;
    // Keep the fingerprint of allocations created with the original host size and QoS.
    if (cpu !== defaultAcsGpuHostResources.cpu || memoryGiB !== defaultAcsGpuHostResources.memoryGiB) identity.push(cpu, memoryGiB);
    if (candidate.qos === 'best-effort') identity.push('qos', candidate.qos);
    if (candidate.inference) {
      const { workers, cpuThreads, nanoBatchSize } = candidate.inference;
      identity.push('inference', workers, cpuThreads);
      if (nanoBatchSize !== undefined) identity.push('nanoBatchSize', nanoBatchSize);
    }
    return identity;
  });
  const configuration = [options.namespace, options.image, options.apiSecretName,
    options.imagePullSecretName, options.podCidrs, candidates,
    options.startupTimeoutSeconds, options.lifetimeSeconds, options.gpuScheduleTimeoutSeconds];
  if (plan.batchSize < candidates.length) configuration.push(plan.batchSize);
  if (options.callbackOrigin) configuration.push(['callbackOrigin', options.callbackOrigin]);
  if (options.gpuWorkerLimit !== undefined) configuration.push(['gpuWorkers', String(options.gpuWorkerLimit)]);
  return hash(JSON.stringify(configuration));
}

export class AcsFunAsrCompute implements FunAsrCompute {
  private readonly options: AcsFunAsrOptions;
  private readonly configMaps: string;
  private readonly jobs: string;
  private readonly pods: string;
  private readonly plan: BatchPlan;
  private readonly plans = new Map<string, BatchPlan>();
  private readonly fingerprint: string;
  private readonly allowed = new BlockList();
  private readonly privateNetwork = new BlockList();

  constructor(options: AcsFunAsrOptions, private readonly request: KubernetesTransport,
    private readonly probe: Probe = readNanoCapacity) {
    this.options = structuredClone(options);
    const namespace = encodeURIComponent(options.namespace);
    this.configMaps = '/api/v1/namespaces/' + namespace + '/configmaps';
    this.pods = '/api/v1/namespaces/' + namespace + '/pods';
    this.jobs = '/apis/batch/v1/namespaces/' + namespace + '/jobs';
    this.plan = { batchSize: options.batchSize, candidates: options.cpuImage
      ? [...options.candidates, { cpuImage: options.cpuImage }] : options.candidates };
    this.fingerprint = planFingerprint(options, this.plan);
    this.plans.set(this.fingerprint, this.plan);
    // Existing allocations keep their original plan when the CPU tier is enabled.
    for (const plan of [options, options.legacyBatch]) {
      if (plan) this.plans.set(planFingerprint(options, plan), plan);
    }
    this.privateNetwork.addSubnet('10.0.0.0', 8);
    this.privateNetwork.addSubnet('172.16.0.0', 12);
    this.privateNetwork.addSubnet('192.168.0.0', 16);
    this.privateNetwork.addSubnet('fc00::', 7, 'ipv6');
    for (const cidr of options.podCidrs) {
      const [address, prefix] = cidr.split('/');
      this.allowed.addSubnet(address!, Number(prefix), isIP(address!) === 6 ? 'ipv6' : 'ipv4');
    }
  }

  private resourceLabels(name: string) {
    return { ...labels(name), ...(this.options.environment && { [environmentLabel]: this.options.environment }) };
  }

  private checkEnvironment(metadata: JsonObject) {
    const environment = object(metadata.labels)[environmentLabel];
    if (environment !== undefined && environment !== this.options.environment) {
      throw new FunAsrComputeError('FUNASR_COMPUTE_ENVIRONMENT_CONFLICT');
    }
  }

  async start(id: string, signal?: AbortSignal, options?: { preferDefault?: boolean; gpuOnly?: boolean }): Promise<void> {
    const name = allocationName(id);
    signal?.throwIfAborted();
    const previous = await this.getAllocation(name, signal);
    if (previous) { this.batchPlan(previous); return; }
    const attempt = randomUUID();
    const startupDeadline = Date.now() + this.options.startupTimeoutSeconds * 1000;
    // A replacement can start at the existing default batch. Keep the original
    // fingerprint and persist the offset before creating any candidate Jobs.
    const plan = options?.gpuOnly ? this.options : this.plan;
    const batchOffset = options?.preferDefault
      ? Math.max(0, plan.candidates.findIndex(candidate => 'cpuImage' in candidate || candidate.qos !== 'best-effort')) : 0;
    const data = { fingerprint: options?.gpuOnly ? planFingerprint(this.options,plan) : this.fingerprint, attempt, startupDeadline: String(startupDeadline),
      phase: 'submitting', submissionComplete: 'false', candidateCount: String(plan.candidates.length),
      batchOffset: String(batchOffset), jobUids: '[]' };
    let claimed: Allocation;
    try {
      claimed = allocation(await this.request({ method: 'POST', path: this.configMaps,
        body: this.configMap({ name, labels: this.resourceLabels(name) }, data) }), name);
    } catch (error) {
      if (!uncertainWrite(error)) throw error;
      const recovered = await this.getAllocation(name, signal);
      if (!recovered) throw error;
      claimed = recovered;
    }
    this.batchPlan(claimed);
    if (claimed.attempt !== attempt || claimed.phase !== 'submitting') return;
    await this.submitBatch(id, claimed, signal);
  }

  private nextOffset(record: Allocation): number {
    const plan = this.batchPlan(record);
    const last = plan.candidates.at(-1)!;
    const gpuCount = record.candidateCount - Number('cpuImage' in last);
    return record.batchOffset === gpuCount ? record.candidateCount : Math.min(record.batchOffset + plan.batchSize, gpuCount);
  }

  private async submitBatch(id: string, record: Allocation, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      await this.completeSubmission(record, [], true);
      await this.release(id);
      signal.throwIfAborted();
    }

    // Mutation requests have their own timeout. Allow every POST to settle before deciding what can be cleaned.
    const candidates = this.batchPlan(record).candidates.slice(record.batchOffset, this.nextOffset(record));
    const jobs = await Promise.allSettled(candidates.map((candidate, index) =>
      this.submitJob(record, candidate, record.batchOffset + index)));
    const jobUids = jobs.flatMap(result => result.status === 'fulfilled' && result.value ? [result.value.uid] : []);
    const updated = await this.completeSubmission(record, jobUids, jobs.every(result => result.status === 'fulfilled'));
    if (signal?.aborted) {
      await this.release(id);
      signal.throwIfAborted();
    }
    if (updated?.phase === 'failed') await this.clearJobs(await this.snapshot(updated, signal));
    if (updated?.phase === 'releasing') await this.finishRelease(updated, signal);
  }

  async status(id: string, signal?: AbortSignal): Promise<FunComputeStatus> {
    signal?.throwIfAborted();
    const record = await this.getAllocation(allocationName(id), signal);
    if (!record) return { state: 'missing' };
    if (record.phase === 'releasing') return this.finishRelease(record, signal);
    this.batchPlan(record);
    if (record.phase === 'submitting' && Date.now() < record.startupDeadline) return { state: 'starting' };
    const current = await this.snapshot(record, signal);
    if (record.phase === 'failed') {
      await this.clearJobs(current);
      return { state: 'failed' };
    }
    if (record.phase === 'selected') return this.selected(record, current, signal);
    if (record.phase === 'batch_releasing') return this.advanceBatch(id, record, current, signal);
    // Do not charge a scheduled Pod's image pull and model load to the GPU inventory wait.
    const scheduleDeadline = record.startupDeadline
      - (this.options.startupTimeoutSeconds - this.options.gpuScheduleTimeoutSeconds) * 1000;
    const waitingForGpu = record.submissionComplete
      && !current.pods.some(pod => pod.scheduled && !pod.terminal && record.jobUids.includes(pod.jobUid));
    if (Date.now() >= (waitingForGpu ? scheduleDeadline : record.startupDeadline) || current.jobs.every(job => job.terminal)) {
      const hasAnotherBatch = record.submissionComplete && this.nextOffset(record) < record.candidateCount;
      const retired = await this.update(record, { phase: hasAnotherBatch ? 'batch_releasing' : 'failed' });
      if (!retired) return { state: 'starting' };
      await this.clearJobs(current);
      return { state: hasAnotherBatch ? 'starting' : 'failed' };
    }
    const winner = await this.firstReady(record, current, signal);
    if (!winner) return { state: 'starting' };
    signal?.throwIfAborted();
    const chosen = await this.update(record, { phase: 'selected', jobUid: winner.pod.jobUid, podUid: winner.pod.uid });
    // An independent observer may have won the resourceVersion race. Its selection is authoritative.
    if (!chosen) return { state: 'starting' };
    return this.selected(chosen, current, signal, winner.capacity);
  }

  private async advanceBatch(id: string, record: Allocation, current: Snapshot, signal?: AbortSignal): Promise<FunComputeStatus> {
    await this.clearJobs(current);
    if (current.jobs.length || current.pods.length) return { state: 'starting' };
    signal?.throwIfAborted();
    const attempt = randomUUID();
    const batchOffset = this.nextOffset(record);
    let next: Allocation | null;
    try {
      next = await this.update(record, {
        attempt, phase: 'submitting', batchOffset,
        startupDeadline: Date.now() + this.options.startupTimeoutSeconds * 1000,
        submissionComplete: false, jobUids: [],
      });
    } catch (error) {
      if (!uncertainWrite(error)) throw error;
      next = await this.getAllocation(record.name);
    }
    if (next?.uid === record.uid && next.batchOffset === batchOffset && next.attempt === attempt) {
      // A polling deadline must not cancel a batch after its claim has committed.
      if (next.phase === 'submitting') await this.submitBatch(id, next);
      if (next.phase === 'releasing' && !next.submissionComplete) {
        const updated = await this.completeSubmission(next, [], true);
        if (updated?.phase === 'releasing') await this.finishRelease(updated);
      }
    }
    signal?.throwIfAborted();
    return { state: 'starting' };
  }

  async release(id: string, signal?: AbortSignal): Promise<FunAsrComputeRelease> {
    const name = allocationName(id);
    for (let attempt = 0; attempt < 3; attempt++) {
      signal?.throwIfAborted();
      const current = await this.getAllocation(name, signal);
      if (!current) return 'released';
      const releasing = current.phase === 'releasing' ? current : await this.update(current, { phase: 'releasing' });
      if (releasing) return (await this.finishRelease(releasing, signal)).state === 'missing' ? 'released' : 'releasing';
    }
    throw new FunAsrComputeError('FUNASR_COMPUTE_STATE_CHANGED');
  }

  private batchPlan(record: Allocation): BatchPlan {
    const plan = this.plans.get(record.fingerprint);
    if (!plan || record.candidateCount !== plan.candidates.length) {
      throw new FunAsrComputeError('FUNASR_COMPUTE_CONFIGURATION_CHANGED');
    }
    return plan;
  }

  private async get(path: string, signal?: AbortSignal): Promise<unknown | null> {
    try { return await this.request({ method: 'GET', path, signal }); }
    catch (error) {
      if (error instanceof KubernetesApiError && error.status === 404) return null;
      throw error;
    }
  }

  private async getAllocation(name: string, signal?: AbortSignal): Promise<Allocation | null> {
    const value = await this.get(this.configMaps + '/' + name, signal);
    if (value !== null) this.checkEnvironment(object(object(value).metadata));
    return value === null ? null : allocation(value, name);
  }

  private configMap(metadata: JsonObject, data: Record<string, string>) {
    return { apiVersion: 'v1', kind: 'ConfigMap', metadata: { namespace: this.options.namespace, ...metadata }, data };
  }

  private async update(record: Allocation,
    change: Partial<Pick<Allocation, 'attempt' | 'phase' | 'batchOffset' | 'startupDeadline' | 'submissionComplete' | 'jobUids' | 'jobUid' | 'podUid'>>) {
    const next = { ...record, ...change };
    const data = { phase: next.phase, attempt: next.attempt, fingerprint: next.fingerprint,
      startupDeadline: String(next.startupDeadline), submissionComplete: String(next.submissionComplete),
      candidateCount: String(next.candidateCount), batchOffset: String(next.batchOffset), jobUids: JSON.stringify(next.jobUids),
      ...(next.jobUid && next.podUid ? { jobUid: next.jobUid, podUid: next.podUid } : {}) };
    const metadata = { name: record.name, uid: record.uid, resourceVersion: record.resourceVersion, labels: this.resourceLabels(record.name) };
    try {
      return allocation(await this.request({ method: 'PUT', path: this.configMaps + '/' + record.name,
        body: this.configMap(metadata, data) }), record.name);
    } catch (error) {
      if (error instanceof KubernetesApiError && (error.status === 404 || error.status === 409)) return null;
      throw error;
    }
  }

  private async completeSubmission(original: Allocation, jobUids: string[], submissionComplete: boolean) {
    let current = original;
    for (let attempt = 0; attempt < 3; attempt++) {
      const phase = current.phase === 'submitting' ? (submissionComplete ? 'active' : 'failed') : current.phase;
      const updated = await this.update(current, { phase, jobUids, submissionComplete });
      if (updated) return updated;
      const latest = await this.getAllocation(original.name);
      if (latest?.uid !== original.uid || latest.attempt !== original.attempt) return null;
      current = latest;
    }
    throw new FunAsrComputeError('FUNASR_COMPUTE_STATE_CHANGED');
  }

  private async submitJob(record: Allocation, candidate: Candidate, index: number): Promise<Reference | null> {
    const name = record.name + '-' + index;
    const gpu = 'model' in candidate ? candidate : undefined;
    const image = 'cpuImage' in candidate ? candidate.cpuImage : this.options.image;
    const { cpu, memoryGiB } = gpu ? gpu.resources ?? defaultAcsGpuHostResources : cpuHostResources;
    const resources = { cpu: String(cpu), memory: `${memoryGiB}Gi`, ...(gpu && { 'nvidia.com/gpu': '1' }) };
    const { apiSecretName, callbackOrigin, gpuWorkerLimit } = this.options;
    const env = [
      { name: 'DEVICE', value: gpu ? 'cuda:0' : 'cpu' },
      { name: 'API_TOKEN', valueFrom: { secretKeyRef: { name: apiSecretName, key: 'API_TOKEN' } } },
    ];
    if (gpu) {
      const workers = gpu.inference?.workers ?? gpuWorkerLimit;
      if (workers !== undefined) env.push({ name: 'GPU_WORKERS', value: String(workers) });
      if (gpu.inference) {
        env.push({ name: 'CPU_THREADS', value: String(gpu.inference.cpuThreads) });
        if (gpu.inference.nanoBatchSize !== undefined) {
          env.push({ name: 'GPU_NANO_BATCH_SIZE', value: String(gpu.inference.nanoBatchSize) });
        }
      }
    }
    if (callbackOrigin) {
      env.push(
        { name: 'CALLBACK_ALLOWED_ORIGINS', value: callbackOrigin },
        { name: 'CALLBACK_SECRET', valueFrom: { secretKeyRef: { name: apiSecretName, key: 'CALLBACK_SECRET' } } },
      );
    }
    const podLabels = { ...this.resourceLabels(record.name),
      'alibabacloud.com/compute-class': gpu ? 'gpu' : 'general-purpose',
      'alibabacloud.com/compute-qos': gpu?.qos ?? 'default',
      ...(gpu && { 'alibabacloud.com/gpu-model-series': gpu.model, 'alibabacloud.com/gpu-driver-version': gpu.driver }) };
    const body = {
      apiVersion: 'batch/v1', kind: 'Job',
      metadata: { name, namespace: this.options.namespace, labels: this.resourceLabels(record.name),
        ownerReferences: [{ apiVersion: 'v1', kind: 'ConfigMap', name: record.name, uid: record.uid, controller: true }] },
      spec: { parallelism: 1, completions: 1, backoffLimit: 0, podReplacementPolicy: 'Failed',
        activeDeadlineSeconds: this.options.lifetimeSeconds,
        ttlSecondsAfterFinished: 60,
        template: { metadata: { labels: podLabels }, spec: {
          restartPolicy: 'Never', automountServiceAccountToken: false,
          securityContext: { seccompProfile: { type: 'RuntimeDefault' } },
          nodeSelector: { 'kubernetes.io/arch': 'amd64', ...(gpu && { 'topology.kubernetes.io/zone': gpu.zone }) },
          imagePullSecrets: [{ name: this.options.imagePullSecretName }],
          containers: [{ name: 'funasr', image,
            securityContext: { runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001,
              allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } },
            ports: [{ name: 'http', containerPort: port }],
            env,
            resources: { requests: resources, limits: resources },
            readinessProbe: { httpGet: { path: '/readyz', port }, periodSeconds: COMPUTE_READINESS_POLL_MS / 1000, timeoutSeconds: 3 },
          }],
        } },
      },
    };
    let value: unknown;
    try {
      value = await this.request({ method: 'POST', path: this.jobs, body });
    } catch (error) {
      if (error instanceof KubernetesApiError && !uncertainWrite(error)) return null;
      if (!uncertainWrite(error)) throw error;
      value = await this.get(this.jobs + '/' + name);
      if (!value) throw error;
    }
    const metadata = object(object(value).metadata);
    this.checkEnvironment(metadata);
    const job = reference(metadata);
    if (job.name !== name || !belongs(metadata, record.name) || !owners(metadata).some(o => o.kind === 'ConfigMap' && o.uid === record.uid)) {
      throw new FunAsrComputeError('FUNASR_COMPUTE_JOB_OWNERSHIP_INVALID');
    }
    return job;
  }

  private listOwned(collection: string, name: string, signal?: AbortSignal) {
    const selector = new URLSearchParams({ labelSelector: ownerLabel + '=' + owner + ',' + allocationLabel + '=' + name });
    return this.request({ method: 'GET', path: collection + '?' + selector, signal });
  }

  async selectedPodGone(id: string, signal?: AbortSignal): Promise<boolean> {
    const name = allocationName(id);
    if (this.options.environment) await this.getAllocation(name, signal);
    const list = await this.listOwned(this.pods, name, signal);
    if (object(object(list).metadata).continue) return false;
    // Selection has already drained the losing Pods. If any process is still present,
    // even while its Pod is terminating, it can still deliver the original result.
    return items(list).every(pod => {
      this.checkEnvironment(object(pod.metadata));
      const phase = object(pod.status).phase;
      return belongs(object(pod.metadata), name) && (phase === 'Failed' || phase === 'Succeeded');
    });
  }

  async selectedEndpointMatches(id: string, baseUrl: string, signal?: AbortSignal): Promise<boolean> {
    const record = await this.getAllocation(allocationName(id), signal);
    if (!record?.podUid || !record.jobUid) return false;
    const list = await this.listOwned(this.pods, record.name, signal);
    if (object(object(list).metadata).continue) return false;
    return items(list).some(pod => {
      const metadata = object(pod.metadata);
      const status = object(pod.status);
      if (metadata.uid !== record.podUid || !belongs(metadata, record.name) ||
        !owners(metadata).some(o => o.kind === 'Job' && o.uid === record.jobUid) ||
        status.phase !== 'Running' || typeof status.podIP !== 'string') return false;
      this.checkEnvironment(metadata);
      return this.endpoint({ ready: true, ip: status.podIP }) === baseUrl;
    });
  }

  private async snapshot(record: Allocation, signal?: AbortSignal): Promise<Snapshot> {
    const [jobs, pods] = await Promise.all([
      this.listOwned(this.jobs, record.name, signal),
      this.listOwned(this.pods, record.name, signal),
    ]);
    if ([jobs, pods].some(list => object(object(list).metadata).continue)) {
      throw new FunAsrComputeError('FUNASR_COMPUTE_KUBERNETES_INCOMPLETE');
    }
    const names = new Set(Array.from({ length: record.candidateCount }, (_, index) => record.name + '-' + index));
    const ownedJobs = items(jobs).flatMap(job => {
      const metadata = object(job.metadata);
      if (!belongs(metadata, record.name) || !owners(metadata).some(o => o.kind === 'ConfigMap' && o.uid === record.uid)) return [];
      if (typeof metadata.name !== 'string' || !names.has(metadata.name)) return [];
      this.checkEnvironment(metadata);
      const deleting = Boolean(metadata.deletionTimestamp);
      const status = object(job.status), spec = object(job.spec);
      const started = typeof status.startTime === 'string' ? Date.parse(status.startTime) : NaN;
      const lifetime = spec.activeDeadlineSeconds;
      const jobLabels = object(object(object(spec.template).metadata).labels);
      const qos = jobLabels['alibabacloud.com/compute-qos'];
      const device: FunAsrDevice = jobLabels['alibabacloud.com/compute-class'] === 'general-purpose' ? 'cpu' : 'cuda:0';
      return [{ ...reference(metadata), deleting, terminal: deleting || condition(status, 'Complete', 'Failed'),
        ...(Number.isFinite(started) && typeof lifetime === 'number' && { expiresAt: new Date(started + lifetime * 1000) }),
        ...(typeof qos === 'string' && { bestEffort: qos === 'best-effort' }), device }];
    });
    const ownedUids = new Set([...record.jobUids, ...ownedJobs.map(job => job.uid)]);
    const ownedPods = items(pods).flatMap(pod => {
      const metadata = object(pod.metadata);
      const jobUid = owners(metadata).find(o => o.kind === 'Job' && o.controller === true)?.uid;
      if (!belongs(metadata, record.name) || typeof jobUid !== 'string' || !ownedUids.has(jobUid)) return [];
      this.checkEnvironment(metadata);
      const status = object(pod.status);
      const terminal = Boolean(metadata.deletionTimestamp) || status.phase === 'Failed' || status.phase === 'Succeeded';
      const scheduled = status.phase === 'Running' || condition(status, 'PodScheduled') || Boolean(object(pod.spec).nodeName);
      const ready = !terminal && status.phase === 'Running' && condition(status, 'Ready');
      const ref = reference(metadata);
      return [{ ...ref, jobUid, terminal, scheduled, ready,
        ip: typeof status.podIP === 'string' ? status.podIP : undefined, startup: ready ? podStartup(status, ref.name) : undefined }];
    });
    return { jobs: ownedJobs, pods: ownedPods };
  }

  private endpoint(pod: Pick<Pod, 'ready' | 'ip'>): string | undefined {
    if (!pod.ready || !pod.ip) return;
    const ip = isIP(pod.ip);
    const family = ip === 6 ? 'ipv6' : 'ipv4';
    if (!ip || !this.privateNetwork.check(pod.ip, family) || !this.allowed.check(pod.ip, family)) return;
    return 'http://' + (ip === 6 ? '[' + pod.ip + ']' : pod.ip) + ':' + port;
  }

  private async firstReady(record: Allocation, current: Snapshot, signal?: AbortSignal) {
    const live = new Map(current.jobs.filter(job => !job.terminal && record.jobUids.includes(job.uid)).map(job => [job.uid, job]));
    const stop = new AbortController();
    const probeSignal = signal ? AbortSignal.any([signal, stop.signal]) : stop.signal;
    const probes = current.pods.flatMap(pod => {
      const job = live.get(pod.jobUid);
      const url = this.endpoint(pod);
      if (!job || !url) return [];
      return [this.probe(url, probeSignal, job.device).then(capacity => {
        if (!capacity) throw new FunAsrComputeError('FUNASR_COMPUTE_NOT_READY');
        return { pod, capacity };
      })];
    });
    try { return await Promise.any(probes); }
    catch { signal?.throwIfAborted(); return null; }
    finally { stop.abort(); }
  }

  private async selected(record: Allocation, current: Snapshot, signal?: AbortSignal, probed?: boolean | number): Promise<FunComputeStatus> {
    signal?.throwIfAborted();
    const winner = current.pods.find(pod => pod.uid === record.podUid && pod.jobUid === record.jobUid);
    const job = current.jobs.find(entry => entry.uid === record.jobUid && !entry.terminal);
    if (!winner || winner.terminal || !job) {
      const failed = await this.update(record, { phase: 'failed' });
      if (!failed) return { state: 'starting' };
      await this.clearJobs(current);
      return { state: 'failed' };
    }
    await this.clearJobs(current, winner.jobUid);
    if (current.jobs.some(job => job.uid !== winner.jobUid) || current.pods.some(pod => pod.uid !== winner.uid)) {
      return { state: 'starting' };
    }
    const url = this.endpoint(winner);
    if (!url) return { state: 'starting' };
    const capacity = probed ?? await this.probe(url, signal, job.device);
    if (!capacity) return { state: 'starting' };
    const latest = await this.getAllocation(record.name, signal);
    if (!latest) return { state: 'missing' };
    if (latest.phase !== 'selected' || latest.uid !== record.uid || latest.podUid !== winner.uid) return { state: 'starting' };
    // The persisted plan and owned Job ordinal identify the winning hardware
    // across Worker restarts, even if a legacy batch was used.
    const candidate = this.batchPlan(record).candidates[Number(job.name.slice(record.name.length + 1))];
    return { state: 'ready', baseUrl: url,
      ...(candidate && 'model' in candidate && candidate.inference && { candidate }),
      ...(typeof capacity === 'number' && {
        slots: capacity, ...(job.expiresAt && { expiresAt: job.expiresAt }), bestEffort: job.bestEffort ?? false,
      }), ...(job.device === 'cpu' && { device: job.device }), ...(winner.startup && { startup: winner.startup }) };
  }

  private async clearJobs(current: Snapshot, keep?: string): Promise<void> {
    await Promise.all(current.jobs.filter(job => job.uid !== keep && !job.deleting)
      .map(job => this.remove(this.jobs, job)));
  }

  private async finishRelease(record: Allocation, signal?: AbortSignal): Promise<FunComputeStatus> {
    const current = await this.snapshot(record, signal);
    await this.clearJobs(current);
    const submissionInFlight = !record.submissionComplete && Date.now() < record.startupDeadline;
    if (submissionInFlight || current.jobs.length || current.pods.length) return { state: 'releasing' };
    await this.remove(this.configMaps, record);
    return await this.getAllocation(record.name, signal) ? { state: 'releasing' } : { state: 'missing' };
  }

  private async remove(collection: string, ref: Reference): Promise<void> {
    const request: KubernetesRequest = { method: 'DELETE', path: collection + '/' + encodeURIComponent(ref.name),
      body: { apiVersion: 'v1', kind: 'DeleteOptions', propagationPolicy: 'Foreground', preconditions: { uid: ref.uid } } };
    try { await this.request(request); }
    catch (error) {
      if (error instanceof KubernetesApiError && error.status === 404) return;
      throw error;
    }
  }
}
