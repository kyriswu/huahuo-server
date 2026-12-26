import { lookup } from 'node:dns/promises';
import { EventEmitter } from 'node:events';
import { request } from 'node:https';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { downloadVideo, openPublicDownload } from '../../src/modules/tasks/video-download.js';
import { stageExternalDocument } from '../../src/modules/ingestion/external-document.js';
import type { AppConfig } from '../../src/config/config.js';

vi.mock('node:dns/promises', () => ({ lookup: vi.fn() }));
vi.mock('node:https', async importOriginal => ({ ...await importOriginal<typeof import('node:https')>(), request: vi.fn() }));

describe('video download', () => {
  let directory: string;
  beforeEach(async () => {
    vi.resetAllMocks();
    vi.stubEnv('WORKER_DOWNLOAD_HTTPS_PROXY', '');
    for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'NO_PROXY', 'no_proxy', 'ALL_PROXY', 'all_proxy']) vi.stubEnv(key, '');
    directory = await mkdtemp(join(tmpdir(), 'video-download-'));
    vi.mocked(lookup).mockResolvedValue([{ address: '8.8.8.8', family: 4 }] as never);
  });
  afterEach(async () => { vi.unstubAllEnvs(); await rm(directory, { recursive: true, force: true }); });

  function respond(status: number, headers: Record<string, string>, body: string) {
    vi.mocked(request).mockImplementationOnce(((_url: unknown, _options: unknown, callback: (response: unknown) => void) => {
      const req = new EventEmitter() as EventEmitter & { end: () => void };
      req.end = () => { queueMicrotask(() => callback(Object.assign(Readable.from([body]), { statusCode: status, headers }))); };
      return req;
    }) as never);
  }

  const documentConfig = (limit = 100) => ({
    appEnv: 'test', rag: { sourceAllowedHosts: ['public.example', 'cdn.example'] },
    storageDriver: 'local', maxUploadBytes: limit, uploadHardMaxBytes: limit,
  } as AppConfig);

  it('stages a complete allowlisted document through the same pinned connection', async () => {
    respond(302, { location: 'https://cdn.example/document.txt' }, '');
    respond(200, { 'content-length': '12', 'content-type': 'text/plain' }, 'document ABC');
    const staged = await stageExternalDocument('https://public.example/document.txt',documentConfig(),new AbortController().signal);
    const stream=await staged.open();
    expect(await text(stream)).toBe('document ABC');
    await staged.cleanup();
    await expect(text(await staged.open())).rejects.toMatchObject({code:'ENOENT'});
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('rejects an unlisted redirect before opening its address', async () => {
    respond(302, { location: 'https://outside.example/file.pdf' }, '');
    await expect(stageExternalDocument('https://public.example/document.pdf',documentConfig(),new AbortController().signal))
      .rejects.toMatchObject({code:'RAG_SOURCE_HOST_NOT_ALLOWED',retryable:false});
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([true,false])('rejects a document over its byte budget (declared=%s)', async declared => {
    const headers: Record<string,string> = declared ? {'content-length':'11'} : {};
    respond(200, headers, 'too big text');
    await expect(stageExternalDocument('https://public.example/document.pdf',documentConfig(10),new AbortController().signal))
      .rejects.toMatchObject({code:'RAG_SOURCE_FILE_TOO_LARGE',retryable:false});
  });

  it('rejects a truncated source response before parser submission', async () => {
    respond(200, {'content-length':'50'}, 'short');
    await expect(stageExternalDocument('https://public.example/document.pdf',documentConfig(),new AbortController().signal))
      .rejects.toMatchObject({code:'RAG_SOURCE_DOWNLOAD_INCOMPLETE',retryable:true});
  });

  it('rejects expired or nonpublic document locations and aborts a pending download', async () => {
    const url='https://public.example/document.pdf', config=documentConfig();
    await expect(stageExternalDocument(url+'?Expires=1',config,new AbortController().signal))
      .rejects.toMatchObject({code:'RAG_SOURCE_URL_EXPIRED'});
    vi.mocked(lookup).mockResolvedValueOnce([{address:'127.0.0.1',family:4}] as never);
    await expect(stageExternalDocument(url,config,new AbortController().signal)).rejects.toMatchObject({code:'RAG_SOURCE_HOST_NOT_ALLOWED'});
    vi.mocked(lookup).mockImplementation(() => new Promise(() => {}) as never);
    const controller=new AbortController();
    const pending=stageExternalDocument(url,config,controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({code:'RAG_SOURCE_DOWNLOAD_FAILED'});
    expect(request).not.toHaveBeenCalled();
  });

  it('streams the video while pinning the validated address', async () => {
    respond(200, { 'content-length': '5' }, 'video');
    const target = join(directory, 'video.mp4');
    await downloadVideo('https://public.example/video', target, new AbortController().signal);
    expect(await readFile(target, 'utf8')).toBe('video');
    const options = vi.mocked(request).mock.calls[0]![1] as { lookup: (host: string, options: unknown, callback: (error: null, address: string, family: number) => void) => void };
    const connected = vi.fn();
    options.lookup('public.example', {}, connected);
    expect(connected).toHaveBeenCalledWith(null, '8.8.8.8', 4);
  });

  it.each([['text/html', '<html>'], ['application/json', '{"error":true}'], ['application/octet-stream', '  <!DOCTYPE html>']])(
    'rejects error pages returned with a 200 response (%s)', async (mime, body) => {
      respond(200, { 'content-type': mime }, body);
      const path = join(directory, 'error.mp4');
      await expect(downloadVideo('https://public.example/video', path, new AbortController().signal)).rejects.toThrow('VIDEO_DOWNLOAD_NOT_MEDIA');
      await expect(readFile(path)).rejects.toMatchObject({code:'ENOENT'});
    });

  it('distinguishes CDN refusal and shares the byte budget across successful transfers', async () => {
    const path = join(directory, 'audio.m4s'), signal = new AbortController().signal, budget = { remaining: 10 };
    respond(403, {}, 'denied');
    await expect(downloadVideo('https://public.example/media', path, signal, budget)).rejects.toThrow('VIDEO_DOWNLOAD_FORBIDDEN');
    respond(200, { 'content-type':'application/octet-stream' }, 'media123');
    await downloadVideo('https://public.example/media', path, signal, budget);
    expect(budget.remaining).toBe(2);
    respond(200, {'content-length':'3'}, 'abc');
    await expect(downloadVideo('https://public.example/media', join(directory,'over'), signal, budget)).rejects.toThrow('VIDEO_DOWNLOAD_TOO_LARGE');
  });

  it('bounds the wait for the first response of a link candidate without consuming its byte budget', async () => {
    const budget = { remaining: 100 };
    vi.useFakeTimers();
    try {
      vi.mocked(lookup).mockImplementation(() => new Promise(() => undefined));
      const pending = downloadVideo('https://slow.example/file', join(directory,'slow'), new AbortController().signal, budget);
      const rejected = expect(pending).rejects.toThrow('VIDEO_DOWNLOAD_TIMEOUT');
      await vi.advanceTimersByTimeAsync(8000);
      await rejected;
      expect(budget.remaining).toBe(100);
      expect(request).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses the configured proxy with the checked IP and original TLS hostname', async () => {
    vi.stubEnv('HTTPS_PROXY', 'http://proxy.example:3128');
    respond(200, { 'content-length': '5' }, 'video');
    const target = join(directory, 'via-proxy');
    await downloadVideo('https://public.example/video', target, new AbortController().signal);
    const [targetUrl, options] = vi.mocked(request).mock.calls[0]! as unknown as [URL, { servername: string; headers: Record<string, string>; agent: unknown }];
    expect(targetUrl.hostname).toBe('8.8.8.8');
    expect(options.servername).toBe('public.example');
    expect(options.headers.host).toBe('public.example');
    expect(options.agent).toBeTruthy();
    expect(await readFile(target, 'utf8')).toBe('video');
  });

  function selectedProxies() {
    return vi.mocked(request).mock.calls.map(call => {
      const options = call[1] as unknown as { agent: { options: { proxyEnv: { HTTPS_PROXY: string } } } };
      return options.agent.options.proxyEnv.HTTPS_PROXY;
    });
  }

  it('prefers the download pool and does not retry a CDN refusal through another exit', async () => {
    vi.stubEnv('HTTPS_PROXY', 'http://shared:3128');
    vi.stubEnv('WORKER_DOWNLOAD_HTTPS_PROXY', 'http://download:3128');
    respond(403, {}, '');
    await expect(downloadVideo('https://public.example/video', join(directory, 'refusal'), new AbortController().signal))
      .rejects.toThrow('VIDEO_DOWNLOAD_FORBIDDEN');
    expect(selectedProxies()).toEqual(['http://download:3128']);
  });

  it('falls back before headers and tries the preferred pool again on the next download', async () => {
    vi.stubEnv('HTTPS_PROXY', 'http://shared:3128');
    vi.stubEnv('WORKER_DOWNLOAD_HTTPS_PROXY', 'http://download:3128');
    vi.mocked(request).mockImplementationOnce((() => {
      const req = new EventEmitter();
      return Object.assign(req, { end: () => queueMicrotask(() => req.emit('error', new Error('ECONNREFUSED'))) });
    }) as never);
    respond(200, {}, 'first');
    respond(200, {}, 'second');
    for (const file of ['first', 'second']) {
      const path = join(directory, file);
      await downloadVideo('https://public.example/video', path, new AbortController().signal);
      expect(await readFile(path, 'utf8')).toBe(file);
    }
    expect(selectedProxies()).toEqual(['http://download:3128', 'http://shared:3128', 'http://download:3128']);
  });

  it.each([false, true])('limits connection time but allows slow headers after TLS (connected=%s)', async connected => {
    vi.stubEnv('HTTPS_PROXY', 'http://shared:3128');
    vi.stubEnv('WORKER_DOWNLOAD_HTTPS_PROXY', 'http://download:3128');
    vi.useFakeTimers();
    try {
      vi.mocked(request).mockImplementationOnce(((_url: URL, _options: unknown, resolve: (response: unknown) => void) => {
        const req = new EventEmitter();
        return Object.assign(req, {
          destroy: (err: Error) => req.emit('error', err),
          end() {
            const socket = new EventEmitter();
            req.emit('socket', socket);
            if (connected) {
              socket.emit('secureConnect');
              setTimeout(() => resolve(Object.assign(Readable.from([]), { statusCode: 200, headers: {} })), 3500);
            }
          },
        });
      }) as never);
      if (!connected) respond(200, {}, 'shared');
      const result = openPublicDownload('https://public.example/video', new AbortController().signal);
      await vi.advanceTimersByTimeAsync(3600);
      (await result).destroy();
      expect(selectedProxies()).toEqual(connected ? ['http://download:3128'] : ['http://download:3128', 'http://shared:3128']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('respects NO_PROXY for the original hostname', async () => {
    vi.stubEnv('WORKER_DOWNLOAD_HTTPS_PROXY', 'http://download:3128');
    vi.stubEnv('HTTPS_PROXY', 'http://proxy.example:3128');
    vi.stubEnv('NO_PROXY', '.example');
    respond(200, { 'content-length': '5' }, 'video');
    await downloadVideo('https://public.example/video', join(directory, 'direct'), new AbortController().signal);
    const [targetUrl, options] = vi.mocked(request).mock.calls[0]! as unknown as [URL, { agent: unknown }];
    expect(targetUrl.hostname).toBe('public.example');
    expect(options.agent).toBe(false);
  });

  it('supports a public IPv6 literal through the proxy without setting DNS SNI', async () => {
    vi.stubEnv('HTTPS_PROXY', 'http://proxy.example:3128');
    respond(200, { 'content-length': '5' }, 'video');
    await downloadVideo('https://[2606:4700:4700::1111]/video', join(directory, 'ipv6'), new AbortController().signal);
    const [targetUrl, options] = vi.mocked(request).mock.calls[0]! as unknown as [URL, { servername?: string; headers: Record<string, string> }];
    expect(targetUrl.hostname).toBe('[2606:4700:4700::1111]');
    expect(options.servername).toBeUndefined();
    expect(options.headers.host).toBe('[2606:4700:4700::1111]');
    expect(lookup).not.toHaveBeenCalled();
  });

  it('rejects embedded URL credentials before contacting a proxy', async () => {
    vi.stubEnv('HTTPS_PROXY', 'http://proxy.example:3128');
    await expect(downloadVideo('https://user:password@public.example/video', join(directory, 'credentials'), new AbortController().signal)).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it.each(['127.0.0.1', '169.254.169.254', '10.0.0.1', '::1', '::ffff:127.0.0.1'])(
    'refuses a private or reserved IP address %s', async address => {
      vi.mocked(lookup).mockResolvedValue([{ address, family: address.includes(':') ? 6 : 4 }] as never);
      await expect(downloadVideo('https://public.example/video', join(directory, 'v'), new AbortController().signal)).rejects.toThrow();
      expect(request).not.toHaveBeenCalled();
    });

  it('revalidates every redirect and stops before contacting a private address', async () => {
    respond(302, { location: 'https://internal.example/video' }, '');
    vi.mocked(lookup).mockResolvedValueOnce([{ address: '8.8.8.8', family: 4 }] as never)
      .mockResolvedValueOnce([{ address: '10.0.0.1', family: 4 }] as never);
    await expect(downloadVideo('https://public.example/video', join(directory, 'v'), new AbortController().signal)).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('follows an allowed redirect to a second public address', async () => {
    respond(302, { location: 'https://cdn.example/video' }, '');
    respond(200, { 'content-length': '5' }, 'video');
    const target = join(directory, 'redirected');
    await downloadVideo('https://public.example/video', target, new AbortController().signal);
    expect(await readFile(target, 'utf8')).toBe('video');
    expect(lookup).toHaveBeenCalledTimes(2);
  });

  it('sends Bilibili playback headers only to its CDN domains, including across redirects', async () => {
    respond(302, { location: 'https://cdn.bilivideo.cn/audio' }, '');
    respond(302, { location: 'https://bilivideo.com.example.org/audio' }, '');
    respond(200, { 'content-length': '5' }, 'audio');
    await downloadVideo('https://cdn.bilivideo.com/audio', join(directory, 'audio'), new AbortController().signal);
    const headers = vi.mocked(request).mock.calls.map(call =>
      (call[1] as { headers: Record<string, string> }).headers);
    for (const header of headers.slice(0, 2)) {
      expect(header).toMatchObject({ referer:'https://www.bilibili.com/', 'user-agent':'Huahuo/0.3' });
    }
    expect(headers[2]).not.toHaveProperty('referer');
    expect(headers[2]).not.toHaveProperty('user-agent');
  });

  it('cancels a slow DNS lookup without starting an HTTP request', async () => {
    vi.mocked(lookup).mockImplementation(() => new Promise(() => {}) as never);
    const controller = new AbortController();
    const download = downloadVideo('https://public.example/video', join(directory, 'cancelled'), controller.signal);
    controller.abort();
    await expect(download).rejects.toMatchObject({ name: 'AbortError' });
    expect(request).not.toHaveBeenCalled();
  });

  it('rejects a hostname with any private DNS answer', async () => {
    vi.mocked(lookup).mockResolvedValue([{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.1', family: 4 }] as never);
    await expect(downloadVideo('https://public.example/video', join(directory, 'mixed'), new AbortController().signal)).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it('tries another validated address if the first connection fails', async () => {
    vi.mocked(lookup).mockResolvedValue([{ address: '2001:4860:4860::8888', family: 6 }, { address: '8.8.8.8', family: 4 }] as never);
    vi.mocked(request).mockImplementationOnce((() => {
      const req = new EventEmitter() as EventEmitter & { end: () => void };
      req.end = () => { queueMicrotask(() => req.emit('error', new Error('connection failed'))); };
      return req;
    }) as never);
    respond(200, { 'content-length': '5' }, 'video');
    const target = join(directory, 'retry');
    await downloadVideo('https://public.example/video', target, new AbortController().signal);
    expect(await readFile(target, 'utf8')).toBe('video');
    expect(request).toHaveBeenCalledTimes(2);
  });

  it('refuses oversized and incomplete responses', async () => {
    respond(200, { 'content-length': '2147483649' }, '');
    await expect(downloadVideo('https://public.example/video', join(directory, 'large'), new AbortController().signal)).rejects.toThrow();
    respond(200, { 'content-length': '10' }, 'short');
    await expect(downloadVideo('https://public.example/video', join(directory, 'short'), new AbortController().signal)).rejects.toThrow();
  });
});
