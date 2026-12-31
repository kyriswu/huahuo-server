import { lookup } from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import { access, readFile, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { dirname } from 'node:path';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import type { Platform } from '../../src/modules/collection-config/plan.js';
import type { DownloadBudget } from '../../src/modules/tasks/video-download.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { extractWorldAudio } from '../../src/modules/external-world/audio.js';
import { extractLocalAudio } from '../../src/modules/tasks/local-audio-extraction.js';
import { videoDownloadByteLimit } from '../../src/modules/tasks/video-download.js';

vi.mock('node:dns/promises', () => ({ lookup: vi.fn() }));
vi.mock('node:https', async original => ({ ...await original<typeof import('node:https')>(), request: vi.fn() }));
vi.mock('../../src/modules/tasks/local-audio-extraction.js', () => ({ extractLocalAudio: vi.fn() }));

async function extract(platform:Platform, urls:string[], signal:AbortSignal, budget?:DownloadBudget) {
  const directory=await mkdtemp(join(tmpdir(),'world-test-'));
  const target=join(directory,'audio.wav');
  try {
    await extractWorldAudio(platform,urls,target,directory,signal,budget);
    return await readFile(target);
  } finally { await rm(directory,{recursive:true,force:true}); }
}

const signal = new AbortController().signal;
const wav = Buffer.alloc(48, 1);
const media = 'https://cdn.zjcdn.com/signed?token=fixture';

function reply(statusCode: number, headers: Record<string,string> = {}, body = 'media') {
  vi.mocked(request).mockImplementationOnce(((_target: URL, _options: unknown, consume: (res: unknown) => void) => {
    const res = Object.assign(Readable.from([Buffer.from(body)]), { statusCode, headers });
    return Object.assign(new EventEmitter(), { end: () => queueMicrotask(() => consume(res)) });
  }) as never);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('NO_PROXY', '*');
  vi.stubEnv('no_proxy', '*');
  vi.mocked(lookup).mockResolvedValue([{ address: '8.8.8.8', family: 4 }] as never);
  vi.mocked(extractLocalAudio).mockImplementation(async (input, target) => {
    expect(await readFile(input, 'utf8')).toBe('media');
    await writeFile(target, wav);
  });
});
afterEach(() => { vi.unstubAllEnvs(); });

describe('external world audio', () => {
  it('tries distinct mirrors and removes the input after extracting the WAV', async () => {
    reply(403);
    reply(200);
    const result = await extract('douyin', [media, media, 'http://v.douyinvod.com/backup'], signal);
    expect(result).toEqual(wav);
    expect(request).toHaveBeenCalledTimes(2);
    expect(vi.mocked(request).mock.calls[1]![0]).toMatchObject({ protocol: 'https:', hostname: 'v.douyinvod.com' });
    await expect(access(dirname(vi.mocked(extractLocalAudio).mock.calls[0]![0]))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('uses the playback Referer for Bilibili DASH without refreshing the source', async () => {
    reply(200);
    await extract('bilibili', ['https://audio.bilivideo.cn/dash.m4s', 'https://cdn.bilivideo.com/b'],signal);
    expect(request).toHaveBeenCalledWith(expect.any(URL),
      expect.objectContaining({ headers: expect.objectContaining({ referer: 'https://www.bilibili.com/' }) }), expect.any(Function));
    expect(request).toHaveBeenCalledTimes(1);
    await expect(access(dirname(vi.mocked(extractLocalAudio).mock.calls[0]![0]))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('accepts the two verified RedNote video hosts and checks the next hop',async()=>{
    reply(302,{location:'https://sns-v28.rednotecdn.com/second'});
    reply(200);
    const result=await extract('xiaohongshu',['https://sns-v11.rednotecdn.com/first'],signal);
    expect(result).toEqual(wav);
    expect(vi.mocked(lookup).mock.calls.map(call=>call[0])).toEqual(['sns-v11.rednotecdn.com','sns-v28.rednotecdn.com']);
  });

  it('excludes unverified RedNote subdomains, host lookalikes and redirects before DNS',async()=>{
    reply(302,{location:'https://other.rednotecdn.com/file'});
    const urls=['https://sns-v12.rednotecdn.com/file','https://sub.sns-v11.rednotecdn.com/file',
      'https://sns-v28.rednotecdn.com.example/file','https://sns-v11.rednotecdn.com/file'];
    await expect(extract('xiaohongshu',urls,signal)).rejects.toMatchObject({code:'WORLD_MEDIA_UNAVAILABLE'});
    expect(vi.mocked(lookup).mock.calls.map(call=>call[0])).toEqual(['sns-v11.rednotecdn.com']);
    expect(extractLocalAudio).not.toHaveBeenCalled();
  });

  it('rejects paths, userinfo, off-platform hosts and off-platform redirects before DNS', async () => {
    reply(302, { location: 'https://xhscdn.com.example/outside' });
    const urls = ['/tmp/video', 'file:///etc/passwd', 'https://user@xhscdn.com/x', 'https://xhscdn.com:9000/x',
      'https://xhscdn.com.example/x', 'https://notxhscdn.com/x', media, 'https://sns-video-hw.xhscdn.com/source'];
    await expect(extract('xiaohongshu', urls, signal)).rejects.toMatchObject({ code: 'WORLD_MEDIA_UNAVAILABLE' });
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledTimes(1);
    expect(extractLocalAudio).not.toHaveBeenCalled();
  });

  it('blocks non-public DNS responses even for a permitted CDN', async () => {
    vi.mocked(lookup).mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }] as never);
    await expect(extract('douyin', [media], signal))
      .rejects.toMatchObject({ code: 'WORLD_MEDIA_FORBIDDEN', blocked: true });
    expect(request).not.toHaveBeenCalled();
  });

  it('bounds total bytes across failed renditions and does not accept an oversized fallback', async () => {
    reply(200);
    vi.mocked(extractLocalAudio).mockRejectedValueOnce(new Error('AUDIO_EXTRACTION_FAILED'));
    reply(200, { 'content-length': String(videoDownloadByteLimit) });
    await expect(extract('douyin', [media, 'https://video.douyinvod.com/file'], signal))
      .rejects.toMatchObject({ code: 'WORLD_MEDIA_UNAVAILABLE' });
    expect(request).toHaveBeenCalledTimes(2);
    expect(extractLocalAudio).toHaveBeenCalledTimes(1);
    await expect(access(dirname(vi.mocked(extractLocalAudio).mock.calls[0]![0]))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('shares the remaining byte budget across Bilibili vendors', async () => {
    const budget = { remaining: 9 };
    reply(200);
    vi.mocked(extractLocalAudio).mockRejectedValueOnce(new Error('AUDIO_EXTRACTION_FAILED'));
    const get = (id: number) => extract('bilibili', ['https://cdn.bilivideo.com/'+id], signal, budget);
    await expect(get(1)).rejects.toMatchObject({ code: 'WORLD_MEDIA_UNAVAILABLE' });
    expect(budget.remaining).toBe(4);
    reply(200, { 'content-length': '5' });
    await expect(get(2)).rejects.toMatchObject({ code: 'WORLD_MEDIA_TOO_LARGE', blocked: true });
    expect(extractLocalAudio).toHaveBeenCalledTimes(1);
  });

  it('limits four expired links and reports a stable refresh code', async () => {
    const urls = Array.from({ length: 8 }, (_, i) => media + i);
    for (let i=0; i<4; i++) reply(403);
    await expect(extract('douyin', urls, signal))
      .rejects.toMatchObject({ message: 'WORLD_MEDIA_UNAVAILABLE', blocked: false });
    expect(request).toHaveBeenCalledTimes(4);
  });

  it('cleans up and skips upload when the work lease is lost during conversion', async () => {
    const lease = new AbortController();
    reply(200);
    vi.mocked(extractLocalAudio).mockImplementationOnce(async (_input, target) => {
      await writeFile(target, wav);
      lease.abort(new Error('WORLD_LEASE_LOST'));
    });
    await expect(extract('douyin', [media], lease.signal)).rejects.toThrow('WORLD_LEASE_LOST');
    await expect(access(dirname(vi.mocked(extractLocalAudio).mock.calls[0]![0]))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
