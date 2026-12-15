import { extractAudio } from '../modules/tasks/audio-input.js';
import { defaultTaskConcurrency } from '../modules/tasks/task-policy.js';
import { randomUUID } from 'node:crypto';
import type { AppConfig } from '../config/config.js';
import { AudioPreparationClient } from '../modules/tasks/audio-preparation.js';
import { audioObjectLink } from '../modules/tasks/audio-object.js';
import { storageFor } from '../modules/storage/port.js';

/** Exercise the same internal API-to-Worker call and return file results as JSON. */
export async function runAudioPreparation(urls: string[], config: AppConfig): Promise<number> {
  if (!urls.length || urls.length > 100) { console.error('Usage: worker --prepare-audio VIDEO_URL [VIDEO_URL ...]'); return 2; }
  const client = new AudioPreparationClient(config);
  try {
    const storage = storageFor(config);
    const objects = await Promise.all(urls.map(videoUrl => client.prepare({ requestId: randomUUID(), videoUrl })));
    console.log(JSON.stringify(await Promise.all(objects.map(object => audioObjectLink(object, storage)))));
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    console.error(/^[A-Z_]+$/u.test(message) ? message : 'AUDIO_PREPARATION_FAILED');
    return 1;
  } finally { await client.close(); }
}

export async function runWorkerAudio(args: string[], signal: AbortSignal): Promise<number> {
  if (args.length === 0 || args.length % 2 !== 0 || args.some(path => path === '')) {
    console.error('Usage: worker --extract-audio FILE_OR_URL OUTPUT [FILE_OR_URL OUTPUT ...]');
    return 2;
  }

  let failed = false;
  const parallel = defaultTaskConcurrency.transcription;
  for (let start = 0; start < args.length && !signal.aborted; start += parallel * 2) {
    const batch: Promise<void>[] = [];
    for (let i = start; i < Math.min(start + parallel * 2, args.length); i += 2) {
      batch.push(extractAudio(args[i]!, args[i + 1]!, signal).catch((error: unknown) => {
        failed = true;
        const code = (error as NodeJS.ErrnoException | null)?.code;
        console.error(`Conversion ${i / 2 + 1} failed (${code ?? 'AUDIO_EXTRACTION_FAILED'})`);
      }));
    }
    await Promise.all(batch);
  }
  return signal.aborted || failed ? 1 : 0;
}
