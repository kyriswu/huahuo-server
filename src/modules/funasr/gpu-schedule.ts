export interface GpuWaitingJob {
  task_id: string;
  created_at: Date;
  gpu_enqueued_at: Date;
  gpu_audio_seconds: number | null;
}

export const gpuShortAudioSeconds = 600;
export const gpuShortTargetSeconds = 120;

export function gpuWorkSeconds(audioSeconds: number | null) {
  return audioSeconds === null ? 60 : 5 + audioSeconds / 15;
}

function project(work: GpuWaitingJob[], availability: number[]) {
  const slots = [...availability];
  return work.map(job => {
    const start = Math.min(...slots);
    const finish = start + gpuWorkSeconds(job.gpu_audio_seconds);
    slots[slots.indexOf(start)] = finish;
    return { start, finish };
  });
}

/** Jobs arrive in dispatch order. Availability is in seconds from this observation. */
export function needsExtraGpu(work: GpuWaitingJob[], availability: number[], allOverEstimate: boolean, now: number) {
  if (!work.length || !availability.length) return false;
  if (allOverEstimate && work[0]!.gpu_enqueued_at.getTime() <= now - 120_000) return true;
  const expected = project(work, availability);
  const expanded = project(work, [...availability, 90]);
  return work.some((job, i) => {
    const age = (now - job.created_at.getTime()) / 1000;
    const audio = job.gpu_audio_seconds;
    const before = expected[i]!, after = expanded[i]!;
    const target = audio !== null && audio <= gpuShortAudioSeconds ? gpuShortTargetSeconds : 600;
    const late = age + before.finish > target || (audio === null && age + before.start > gpuShortTargetSeconds);
    return late && before.finish - after.finish >= 60 && job.gpu_enqueued_at.getTime() <= now - 15_000;
  });
}
