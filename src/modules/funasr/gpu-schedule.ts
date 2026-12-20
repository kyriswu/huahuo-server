import type { FunAsrDevice } from '../../integrations/funasr-compute/types.js';

export interface WaitingAsrJob {
  task_id: string;
  created_at: Date;
  gpu_enqueued_at: Date;
  gpu_audio_seconds: number | null;
  gpu_recovered_at: Date | null;
}

export const gpuShortAudioSeconds = 600;
export const gpuShortTargetSeconds = 120;

export function asrWorkSeconds(audioSeconds: number | null, device: FunAsrDevice) {
  if (audioSeconds === null) return device === 'cpu' ? 120 : 60;
  // Long recordings on the 16 GB GPU tier need additional time for
  // inference and delivery. Preserve the short-audio estimate.
  const gpuRate = audioSeconds <= gpuShortAudioSeconds ? 15 : 10;
  return 5 + audioSeconds / (device === 'cpu' ? 8 : gpuRate);
}

export interface AsrSlot {
  device: FunAsrDevice;
  availableIn: number;
}

function project(work: WaitingAsrJob[], availability: AsrSlot[]) {
  const slots = availability.map(slot => ({ ...slot }));
  return work.map(job => {
    let selected = slots[0]!;
    let finish = selected.availableIn + asrWorkSeconds(job.gpu_audio_seconds, selected.device);
    for (const slot of slots) {
      const candidate = slot.availableIn + asrWorkSeconds(job.gpu_audio_seconds, slot.device);
      if (candidate < finish) { selected = slot; finish = candidate; }
    }
    const start = selected.availableIn;
    selected.availableIn = finish;
    return { start, finish };
  });
}

/** Jobs arrive in dispatch order. Availability is in seconds from this observation. */
export function needsExtraCompute(work: WaitingAsrJob[], availability: AsrSlot[], allOverEstimate: boolean, now: number) {
  if (!work.length || !availability.length) return false;
  if (allOverEstimate && work[0]!.gpu_enqueued_at.getTime() <= now - 120_000) return true;
  const expected = project(work, availability);
  // The next round always tries GPU first. The CPU fallback is considered only if both GPU batches fail.
  const expanded = project(work, [...availability, { device: 'cuda:0', availableIn: 90 }]);
  return work.some((job, i) => {
    const age = (now - job.created_at.getTime()) / 1000;
    const audio = job.gpu_audio_seconds;
    const before = expected[i]!, after = expanded[i]!;
    const target = audio !== null && audio <= gpuShortAudioSeconds ? gpuShortTargetSeconds : 600;
    const late = age + before.finish > target || (audio === null && age + before.start > gpuShortTargetSeconds);
    return late && before.finish - after.finish >= 60 && job.gpu_enqueued_at.getTime() <= now - 15_000;
  });
}
