import { lookup } from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import { access, readFile, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { dirname } from 'node:path';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withWorldAudio } from '../../src/modules/external-world/audio.js';
import { extractLocalAudio } from '../../src/modules/tasks/local-audio-extraction.js';
import { videoDownloadByteLimit } from '../../src/modules/tasks/video-download.js';

vi.mock('node:dns/promises', () => ({ lookup: vi.fn() }));
vi.mock('node:https', async original => ({ ...await original<typeof import('node:https')>(), request: vi.fn() }));
vi.mock('../../src/modules/tasks/local-audio-extraction.js', () => ({ extractLocalAudio: vi.fn() }));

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
  it('tries distinct mirrors and removes the input before streaming the WAV', async () => {
    reply(403);
    reply(200);
    const result = await withWorldAudio('douyin', [media, media, 'http://v.douyinvod.com/backup'], signal, async audio => {
      expect(audio).toMatchObject({ filename: 'audio.wav', sizeBytes: wav.length, mimeType: 'audio/wav' });
      const [input] = vi.mocked(extractLocalAudio).mock.calls[0]!;
      await expect(access(input)).rejects.toMatchObject({ code: 'ENOENT' });
      return buffer(audio.body);
    });
    expect(result).toEqual(wav);
    expect(request).toHaveBeenCalledTimes(2);
    expect(vi.mocked(request).mock.calls[1]![0]).toMatchObject({ protocol: 'https:', hostname: 'v.douyinvod.com' });
    await expect(access(dirname(vi.mocked(extractLocalAudio).mock.calls[0]![0]))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('uses the playback Referer for Bilibili DASH and preserves a failing submit without refreshing the source', async () => {
    reply(200);
    const failure = new Error('FUNASR_TRANSPORT_FAILED');
    const submit = vi.fn(async () => { throw failure; });
    await expect(withWorldAudio('bilibili', ['https://audio.bilivideo.cn/dash.m4s', 'https://cdn.bilivideo.com/b'],
      signal, submit)).rejects.toBe(failure);
    expect(request).toHaveBeenCalledWith(expect.any(URL),
      expect.objectContaining({ headers: expect.objectContaining({ referer: 'https://www.bilibili.com/' }) }), expect.any(Function));
    expect(request).toHaveBeenCalledTimes(1);
    await expect(access(dirname(vi.mocked(extractLocalAudio).mock.calls[0]![0]))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('rejects paths, userinfo, off-platform hosts and off-platform redirects before DNS', async () => {
    reply(302, { location: 'https://xhscdn.com.example/outside' });
    const urls = ['/tmp/video', 'file:///etc/passwd', 'https://user@xhscdn.com/x', 'https://xhscdn.com:9000/x',
      'https://xhscdn.com.example/x', 'https://notxhscdn.com/x', media, 'https://sns-video-hw.xhscdn.com/source'];
    await expect(withWorldAudio('xiaohongshu', urls, signal, vi.fn())).rejects.toMatchObject({ code: 'WORLD_MEDIA_UNAVAILABLE' });
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledTimes(1);
    expect(extractLocalAudio).not.toHaveBeenCalled();
  });

  it('blocks non-public DNS responses even for a permitted CDN', async () => {
    vi.mocked(lookup).mockResolvedValueOnce([{ address: '127.0.0.1', family: 4 }] as never);
    await expect(withWorldAudio('douyin', [media], signal, vi.fn()))
      .rejects.toMatchObject({ code: 'WORLD_MEDIA_FORBIDDEN', blocked: true });
    expect(request).not.toHaveBeenCalled();
  });

  it('bounds total bytes across failed renditions and does not accept an oversized fallback', async () => {
    reply(200);
    vi.mocked(extractLocalAudio).mockRejectedValueOnce(new Error('AUDIO_EXTRACTION_FAILED'));
    reply(200, { 'content-length': String(videoDownloadByteLimit) });
    await expect(withWorldAudio('douyin', [media, 'https://video.douyinvod.com/file'], signal, vi.fn()))
      .rejects.toMatchObject({ code: 'WORLD_MEDIA_UNAVAILABLE' });
    expect(request).toHaveBeenCalledTimes(2);
    expect(extractLocalAudio).toHaveBeenCalledTimes(1);
    await expect(access(dirname(vi.mocked(extractLocalAudio).mock.calls[0]![0]))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('shares the remaining byte budget across Bilibili vendors', async () => {
    const budget = { remaining: 9 };
    reply(200);
    vi.mocked(extractLocalAudio).mockRejectedValueOnce(new Error('AUDIO_EXTRACTION_FAILED'));
    const submit = vi.fn();
    const get = (id: number) => withWorldAudio('bilibili', ['https://cdn.bilivideo.com/'+id], signal, submit, budget);
    await expect(get(1)).rejects.toMatchObject({ code: 'WORLD_MEDIA_UNAVAILABLE' });
    expect(budget.remaining).toBe(4);
    reply(200, { 'content-length': '5' });
    await expect(get(2)).rejects.toMatchObject({ code: 'WORLD_MEDIA_TOO_LARGE', blocked: true });
    expect(extractLocalAudio).toHaveBeenCalledTimes(1);
    expect(submit).not.toHaveBeenCalled();
  });

  it('limits four expired links and reports a stable refresh code', async () => {
    const urls = Array.from({ length: 8 }, (_, i) => media + i);
    for (let i=0; i<4; i++) reply(403);
    await expect(withWorldAudio('douyin', urls, signal, vi.fn()))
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
    const submit = vi.fn();
    await expect(withWorldAudio('douyin', [media], lease.signal, submit)).rejects.toThrow('WORLD_LEASE_LOST');
    expect(submit).not.toHaveBeenCalled();
    await expect(access(dirname(vi.mocked(extractLocalAudio).mock.calls[0]![0]))).rejects.toMatchObject({ code: 'ENOENT' });
  });
});
