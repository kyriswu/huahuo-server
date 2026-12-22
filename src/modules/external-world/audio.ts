import { mkdtemp, open, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import { mediaUrl } from '../../lib/link-extraction/index.js';
import type { Platform } from '../collection-config/plan.js';
import { extractLinkAudio } from '../tasks/audio-input.js';
import { extractLocalAudio } from '../tasks/local-audio-extraction.js';
import { downloadMedia, type DownloadBudget } from '../tasks/video-download.js';
import { WorldProviderError } from './provider.js';

export interface WorldAudio {
  body: Readable;
  sizeBytes: number;
  filename: string;
  mimeType: 'audio/wav';
}

const playbackHosts: Record<Platform, RegExp> = {
  bilibili: /(?:^|\.)bilivideo\.(?:com|cn)$|^upos-[a-z0-9-]+\.akamaized\.net$/u,
  xiaohongshu: /(?:^|\.)xhscdn\.com$/u,
  douyin: /(?:^|\.)(?:(?:zjcdn|amemv|douyin|douyinvod|bytevod|byteimg)\.com|bytecdn\.cn)$/u,
};

function allowed(platform: Platform, url: URL) {
  return url.protocol === 'https:' && !url.port && !url.username && !url.password &&
    !url.hash && url.href.length <= 8192 && playbackHosts[platform].test(url.hostname);
}

async function prepare(platform: Platform, sources: string[], directory: string, signal: AbortSignal, budget?: DownloadBudget) {
  const candidates = [];
  for (const raw of sources) {
    const href = mediaUrl(raw);
    if (!href) continue;
    const url = new URL(href);
    url.protocol = 'https:';
    if (allowed(platform, url)) candidates.push({ urls: [url.href] });
  }
  const target = join(directory, 'audio.wav');
  const input = join(directory, 'source.mp4');
  const timeout = AbortSignal.timeout(60 * 60_000);
  const deadline = AbortSignal.any([signal, timeout]);
  try {
    // One shared download budget for all renditions. Every redirect also goes
    // through the platform allowlist before the downloader pins a public IP.
    await extractLinkAudio(candidates, target, deadline, async (url, output, current, budget) => {
      try {
        await downloadMedia(url, input, current, budget, address => {
          if (!allowed(platform, address)) throw new Error('VIDEO_DOWNLOAD_FORBIDDEN');
        });
        await extractLocalAudio(input, output, current);
      } finally {
        await rm(input, { force: true });
      }
    }, budget);
    deadline.throwIfAborted();
    return await open(target, 'r');
  } catch (error) {
    signal.throwIfAborted();
    if (timeout.aborted) throw new WorldProviderError('WORLD_MEDIA_TIMEOUT');
    const code = error instanceof Error ? error.message : '';
    if (code === 'VIDEO_DOWNLOAD_TOO_LARGE') throw new WorldProviderError('WORLD_MEDIA_TOO_LARGE', true);
    if (code === 'VIDEO_DOWNLOAD_ADDRESS_INVALID') throw new WorldProviderError('WORLD_MEDIA_FORBIDDEN', true);
    if (code.startsWith('VIDEO_DOWNLOAD_') || code === 'AUDIO_EXTRACTION_FAILED' || code === 'LINK_MEDIA_URL_UNAVAILABLE') {
      throw new WorldProviderError('WORLD_MEDIA_UNAVAILABLE');
    }
    throw new WorldProviderError('WORLD_AUDIO_PREPARATION_FAILED');
  }
}

/** One public work or Bilibili part. The upload must finish before consume returns. */
export async function withWorldAudio<T>(platform: Platform, sources: string[], signal: AbortSignal,
  consume: (audio: WorldAudio) => Promise<T>, budget?: DownloadBudget): Promise<T> {
  signal.throwIfAborted();
  const directory = await mkdtemp(join(tmpdir(), 'world-audio-'));
  try {
    const file = await prepare(platform, sources, directory, signal, budget);
    try {
      const { size } = await file.stat();
      if (size <= 44 || size > 1024 ** 3) throw new WorldProviderError('WORLD_AUDIO_SIZE_INVALID', true);
      signal.throwIfAborted();
      const body = file.createReadStream();
      try {
        return await consume({ body, sizeBytes: size, filename: 'audio.wav', mimeType: 'audio/wav' });
      } finally {
        body.destroy();
      }
    } finally {
      await file.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
