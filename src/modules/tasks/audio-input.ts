import { mkdtemp, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { extractLocalAudio } from './local-audio-extraction.js';
import { downloadVideo } from './video-download.js';

/** Complete one conversion before returning to the Worker caller. */
export async function extractAudio(input: string, output: string, signal: AbortSignal): Promise<void> {
  if (!/^https?:\/\//iu.test(input)) return extractLocalAudio(input, output, signal);
  signal.throwIfAborted();
  const directory = await mkdtemp(join(dirname(resolve(output)), '.video-'));
  try {
    const video = join(directory, 'input.mp4');
    await downloadVideo(input, video, signal);
    await extractLocalAudio(video, output, signal);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
