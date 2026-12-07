import { mkdtemp, rm } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { LinkError, mediaUrl, type LinkMediaSource } from '../../lib/link-extraction/index.js';
import { extractLocalAudio } from './local-audio-extraction.js';
import { downloadVideo, videoDownloadByteLimit, type DownloadBudget } from './video-download.js';

/** Complete one conversion before returning to the Worker caller. */
export async function extractAudio(input: string, output: string, signal: AbortSignal, budget?: DownloadBudget): Promise<void> {
  if (!/^https?:\/\//iu.test(input)) return extractLocalAudio(input, output, signal);
  signal.throwIfAborted();
  const directory = await mkdtemp(join(dirname(resolve(output)), '.video-'));
  try {
    const video = join(directory, 'input.mp4');
    await downloadVideo(input, video, signal, budget);
    await extractLocalAudio(video, output, signal);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

// Prefer a diagnosis from actual media over a subsequent transport failure on a backup.
const candidateFailures = ['AUDIO_EXTRACTION_FAILED', 'VIDEO_DOWNLOAD_FORBIDDEN', 'VIDEO_DOWNLOAD_NOT_MEDIA',
  'VIDEO_DOWNLOAD_TOO_LARGE', 'VIDEO_DOWNLOAD_INCOMPLETE', 'VIDEO_DOWNLOAD_TIMEOUT', 'VIDEO_DOWNLOAD_FAILED'];

/** Exhaust only provider-supplied locations for this part. Never re-download another mirror of a rejected file. */
export async function extractLinkAudio(sources: LinkMediaSource[], output: string, signal: AbortSignal, convert = extractAudio) {
  const budget = { remaining: videoDownloadByteLimit };
  const tried = new Set<string>();
  const rejectedResponses = new Set<string>();
  let failure: unknown = new LinkError('LINK_MEDIA_URL_UNAVAILABLE');
  let priority = candidateFailures.length;
  for (const [index, source] of sources.entries()) {
    for (const candidate of source.urls.slice(0, 2)) {
      const url = mediaUrl(candidate);
      if (!url || tried.has(url)) continue;
      signal.throwIfAborted();
      if (tried.size >= 4 || budget.remaining <= 0) throw failure;
      tried.add(url);
      try {
        return await convert(url, output, signal, budget);
      } catch (error) {
        signal.throwIfAborted();
        const code = error instanceof Error ? error.message : '';
        const rank = candidateFailures.indexOf(code);
        if (rank < 0) throw error;
        if (rank < priority) { failure = error; priority = rank; }
        if (code === 'AUDIO_EXTRACTION_FAILED' || code === 'VIDEO_DOWNLOAD_TOO_LARGE') break;
        if (code === 'VIDEO_DOWNLOAD_FORBIDDEN' || code === 'VIDEO_DOWNLOAD_NOT_MEDIA') {
          if (rejectedResponses.has(code)) throw failure;
          rejectedResponses.add(code);
          // Try an independent rendition before another URL for the same rejected response.
          if (index + 1 < sources.length) break;
        }
      }
    }
  }
  throw failure;
}
