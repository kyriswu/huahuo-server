import { stat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { mediaUrl } from '../../lib/link-extraction/index.js';
import type { Platform } from '../collection-config/plan.js';
import { extractLinkAudio } from '../tasks/audio-input.js';
import { extractLocalAudio } from '../tasks/local-audio-extraction.js';
import { downloadMedia, type DownloadBudget } from '../tasks/video-download.js';
import { WorldProviderError } from './provider.js';

const playbackHosts: Record<Platform, RegExp> = {
  bilibili: /(?:^|\.)bilivideo\.(?:com|cn)$|^upos-[a-z0-9-]+\.akamaized\.net$/u,
  // Only the two additional video hosts verified with complete RedNote samples.
  xiaohongshu: /(?:^|\.)xhscdn\.com$|^sns-v(?:11|28)\.rednotecdn\.com$/u,
  douyin: /(?:^|\.)(?:(?:zjcdn|amemv|douyin|douyinvod|bytevod|byteimg)\.com|bytecdn\.cn)$/u,
};

function allowed(platform: Platform, url: URL) {
  return url.protocol === 'https:' && !url.port && !url.username && !url.password &&
    !url.hash && url.href.length <= 8192 && playbackHosts[platform].test(url.hostname);
}

export async function extractWorldAudio(platform: Platform, sources: string[], target: string, directory: string, signal: AbortSignal, budget?: DownloadBudget) {
  const candidates = [];
  for (const raw of sources) {
    const href = mediaUrl(raw);
    if (!href) continue;
    const url = new URL(href);
    url.protocol = 'https:';
    if (allowed(platform, url)) candidates.push({ urls: [url.href] });
  }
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
    const {size} = await stat(target);
    if (size<=44 || size>1024**3) throw new WorldProviderError('WORLD_AUDIO_SIZE_INVALID',true);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof WorldProviderError) throw error;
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
