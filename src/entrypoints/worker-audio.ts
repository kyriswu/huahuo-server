import { extractLocalAudio } from '../modules/tasks/local-audio-extraction.js';
import { defaultTaskConcurrency } from '../modules/tasks/task-policy.js';

export async function runWorkerAudio(args: string[], signal: AbortSignal): Promise<number> {
  if (args.length === 0 || args.length % 2 !== 0 || args.some(path => path === '')) {
    console.error('Usage: worker --extract-audio INPUT OUTPUT [INPUT OUTPUT ...]');
    return 2;
  }

  let failed = false;
  const parallel = defaultTaskConcurrency.content;
  for (let start = 0; start < args.length && !signal.aborted; start += parallel * 2) {
    const batch: Promise<void>[] = [];
    for (let i = start; i < Math.min(start + parallel * 2, args.length); i += 2) {
      batch.push(extractLocalAudio(args[i]!, args[i + 1]!, signal).catch((error: unknown) => {
        failed = true;
        const code = (error as NodeJS.ErrnoException | null)?.code;
        console.error(`Conversion ${i / 2 + 1} failed (${code ?? 'AUDIO_EXTRACTION_FAILED'})`);
      }));
    }
    await Promise.all(batch);
  }
  return signal.aborted || failed ? 1 : 0;
}
