import type { AcsFunAsrOptions, AcsGpuCandidate, FunAsrDevice } from '../../integrations/funasr-compute/types.js';

export interface WaitingAsrJob {
  task_id: string;
  created_at: Date;
  gpu_enqueued_at: Date;
  gpu_audio_seconds: number | null;
  gpu_recovered_at: Date | null;
  tianlai_eligible?: boolean;
  world?: boolean;
}

export const gpuShortAudioSeconds = 600;
export const gpuShortTargetSeconds = 120;
export const deliveryAllowanceSeconds = 60;

// docs/benchmarks/2026-12-21-compute: aggregate rates for TWO lanes, lower
// sustained observation. Reserve another 15s for placement/image startup.
const profiles = {
  T4: { cpu: 8, memoryGiB: 32, short: 32.7538, sustained: 24.0074, startup: 186 + 15 },
  A10: { cpu: 6, memoryGiB: 24, short: 65.0804, sustained: 54.2839, startup: 74 + 15 },
  L20: { cpu: 6, memoryGiB: 24, short: 105.6273, sustained: 85.4278, startup: 55 + 15 },
};

function gpuProfile(candidate?: AcsGpuCandidate) {
  if (!candidate || !Object.hasOwn(profiles, candidate.model)) return;
  const profile = profiles[candidate.model as keyof typeof profiles];
  if (candidate.resources?.cpu === profile.cpu && candidate.resources.memoryGiB === profile.memoryGiB
    && candidate.inference?.workers === 2 && candidate.inference.cpuThreads === profile.cpu / 2
    && candidate.inference.nanoBatchSize === 16) return profile;
}

export function asrWorkSeconds(audioSeconds: number | null, device: FunAsrDevice, candidate?: AcsGpuCandidate) {
  if (audioSeconds === null) return device === 'cpu' ? 120 : 60;
  if (device === 'cpu') return 5 + audioSeconds / 8;
  // Without a matching benchmark (also used for lifetime admission), stay conservative.
  const profile = gpuProfile(candidate);
  const short = audioSeconds <= gpuShortAudioSeconds;
  const rate = profile ? (short ? profile.short : profile.sustained) / 2 : short ? 15 : 10;
  return 5 + audioSeconds / rate;
}

export interface AsrSlot {
  device: FunAsrDevice;
  availableIn: number;
  candidate?: AcsGpuCandidate;
  expiresIn?: number;
}

function project(work: WaitingAsrJob[], availability: AsrSlot[]) {
  const slots = availability.map(slot => ({ ...slot }));
  return work.map(job => {
    let selected: AsrSlot | undefined, finish = Infinity;
    const audio = job.gpu_audio_seconds;
    for (const slot of slots) {
      // Dispatch never holds work waiting for a faster machine that is still starting.
      if (selected && slot.availableIn > selected.availableIn) continue;
      // Use the same conservative expiry check as real admission.
      if (slot.expiresIn !== undefined && slot.availableIn + asrWorkSeconds(audio, slot.device)
        + deliveryAllowanceSeconds >= slot.expiresIn) continue;
      const end = slot.availableIn + asrWorkSeconds(audio, slot.device, slot.candidate);
      if (!selected || slot.availableIn < selected.availableIn || end < finish) { selected = slot; finish = end; }
    }
    if (selected) selected.availableIn = finish;
    return finish;
  });
}

type Inventory = Pick<AcsFunAsrOptions, 'candidates' | 'startupTimeoutSeconds' | 'lifetimeSeconds'>;

/** Estimate the fastest configured candidate in the existing parallel inventory
 * race. Only a real readiness observation can grant dispatch capacity. */
function extraSlots(inventory?: Inventory): AsrSlot[] {
  let fastest: AcsGpuCandidate | undefined;
  let startup = Infinity;
  const timeout = inventory?.startupTimeoutSeconds ?? Infinity;
  for (const candidate of inventory?.candidates ?? []) {
    const profile = gpuProfile(candidate);
    if (profile && profile.startup < startup && profile.startup < timeout) {
      fastest = candidate;
      startup = profile.startup;
    }
  }
  return Array.from({ length: fastest ? 2 : 1 }, () => ({
    device: 'cuda:0', availableIn: fastest ? startup : 90, candidate: fastest, expiresIn: inventory?.lifetimeSeconds,
  }));
}

export function needsExtraCompute(work: WaitingAsrJob[], availability: AsrSlot[], allOverEstimate: boolean,
  now: number, inventory?: Inventory) {
  if (!work.length || !availability.length) return false;
  if (allOverEstimate && work[0]!.gpu_enqueued_at.getTime() <= now - 120_000) return true;
  if (!work.some(job => job.gpu_enqueued_at.getTime() <= now - 15_000)) return false;
  const expected = project(work, availability);
  const expanded = project(work, [...availability, ...extraSlots(inventory)]);
  return work.some((job, i) => job.gpu_enqueued_at.getTime() <= now - 15_000 && expected[i]! - expanded[i]! >= 60);
}

// End-to-end targets, measured from task creation. Unknown durations use the middle tier.
function budgetLeft(job: WaitingAsrJob, now: number) {
  const seconds = job.gpu_audio_seconds;
  const target = seconds === null ? 300 : seconds <= 120 ? 60 : seconds <= 1800 ? 300 : 540;
  return target - Math.max(0, now - job.created_at.getTime()) / 1000;
}

/** Free slots have already been filled. Reserve the existing pool for work it
 * can finish in time, then compare a single cold Pod with the remaining API work. */
export function tianlaiFallbacks(work: WaitingAsrJob[], slots: AsrSlot[], now: number, idleMs: number, inventory?: Inventory) {
  const expected = project(work, slots);
  const spill = work.filter((job, i) => job.tianlai_eligible && expected[i]! > budgetLeft(job, now));
  const fallback = new Set(spill.map(job => job.task_id));
  if (!spill.length) return fallback;
  const a10 = inventory?.candidates.find(c => c.model === 'A10' && c.qos === 'best-effort' && gpuProfile(c));
  if (!a10) return fallback;
  const startup = profiles.A10.startup;
  const candidates = spill.filter(job => job.gpu_audio_seconds !== null && budgetLeft(job, now) > startup);
  const coldSlot: AsrSlot = { device: 'cuda:0', candidate: a10, availableIn: startup };
  const projected = project(candidates, [coldSlot, coldSlot]);
  const eligible = candidates.filter((job, i) => projected[i]! <= budgetLeft(job, now));
  if (!eligible.length) return fallback;
  // Compare in yuan-seconds. Only count audio the new Pod can finish within budget.
  const api = eligible.reduce((sum, job) => sum + job.gpu_audio_seconds!, 0) * 0.8;
  const finish = Math.max(...project(eligible, [coldSlot, coldSlot]));
  if ((finish + idleMs / 1000) * 3.192 < api) {
    for (const job of eligible) fallback.delete(job.task_id);
  }
  return fallback;
}
