import { lookup } from 'node:dns/promises';
import { open, unlink } from 'node:fs/promises';
import { Agent as HttpAgent, request as httpRequest, type IncomingMessage } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import ipaddr from 'ipaddr.js';
import { loadEgress } from '../../config/egress.js';
import { publicProxyForUrl } from '../../integrations/egress.js';

export const videoDownloadByteLimit = 2 * 1024 * 1024 * 1024;
export interface DownloadBudget { remaining: number }
const redirects = new Set([301, 302, 303, 307, 308]);
const nonMediaMime = /^(?:text\/html|application\/(?:xhtml\+xml|json|[\w.-]+\+json|dash\+xml|(?:vnd\.apple\.|x-)mpegurl))(?:\s*;|$)/iu;
const nonMediaPrefix = /^\s*(?:<!doctype\s+html|<html(?:\s|>)|<\?xml|#EXTM3U|\{\s*"|\[\s*[{"])/iu;

function downloadError(code: string): Error {
  return Object.assign(new Error(code), { code });
}

async function addressesFor(url: URL, signal: AbortSignal) {
  signal.throwIfAborted();
  const host = url.hostname.replace(/^\[|\]$/gu, '');
  let abort!: () => void;
  const cancelled = new Promise<never>((_resolve, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  let addresses: { address: string; family: number }[];
  try {
    signal.throwIfAborted();
    addresses = isIP(host)
      ? [{ address: host, family: isIP(host) }]
      : await Promise.race([lookup(host, { all: true, verbatim: true }), cancelled]);
  } catch {
    signal.throwIfAborted();
    throw downloadError('VIDEO_DOWNLOAD_FAILED');
  } finally {
    signal.removeEventListener('abort', abort);
  }
  signal.throwIfAborted();
  if (!addresses.length || addresses.some(({ address }) =>
    !ipaddr.isValid(address) || ipaddr.process(address).range() !== 'unicast')) {
    throw downloadError('VIDEO_DOWNLOAD_ADDRESS_INVALID');
  }
  return addresses;
}

async function responseFor(url: URL, signal: AbortSignal): Promise<IncomingMessage> {
  if (!['http:', 'https:'].includes(url.protocol) || !url.hostname || url.username || url.password) {
    throw downloadError('VIDEO_DOWNLOAD_URL_INVALID');
  }
  const addresses = await addressesFor(url, signal);
  const request = url.protocol === 'https:' ? httpsRequest : httpRequest;
  const shared = publicProxyForUrl(url);
  const preferred = loadEgress(process.env).download;
  const attempts = addresses.map(address => ({ address, proxy: shared, primary: false }));
  // The test proxy accepts CONNECT to IPv4:443. Preserve NO_PROXY and every original fallback.
  const ipv4 = addresses.find(address => address.family === 4);
  if (shared && preferred && preferred !== shared && ipv4 && url.protocol === 'https:' && !url.port) {
    attempts.unshift({ address: ipv4, proxy: preferred, primary: true });
  }
  const originalHost = url.hostname.replace(/^\[|\]$/gu, '');
  // Bilibili public playback CDN requests require the site's Referer.
  const playbackHeaders = /\.bilivideo\.(?:com|cn)$/u.test(originalHost)
    ? { referer: 'https://www.bilibili.com/', 'user-agent': 'Huahuo/0.3' }
    : {};
  let lastError = 'VIDEO_DOWNLOAD_FAILED';
  for (const { address, proxy, primary } of attempts) {
    const target = new URL(url);
    if (proxy) target.hostname = address.family === 6 ? `[${address.address}]` : address.address;
    const proxyOptions = { keepAlive: false, proxyEnv: { HTTP_PROXY: proxy, HTTPS_PROXY: proxy } };
    const agent = proxy ? (url.protocol === 'https:' ? new HttpsAgent(proxyOptions) : new HttpAgent(proxyOptions)) : false;
    try {
      return await new Promise((resolve, reject) => {
        const outgoing = request(target, {
          agent,
          family: address.family,
          signal,
          timeout: 30_000,
          lookup: (_host, _options, callback) => callback(null, address.address, address.family),
          ...(proxy && !isIP(originalHost) ? { servername: originalHost } : {}),
          headers: { host: url.host, 'accept-encoding': 'identity', ...playbackHeaders },
        }, response => {
          clearTimeout(timer);
          resolve(response);
        });
        // Bound tunnel establishment, not the CDN's response time or body transfer.
        const timer = primary
          ? setTimeout(() => outgoing.destroy(downloadError('VIDEO_DOWNLOAD_TIMEOUT')), 2500)
          : undefined;
        if (primary) outgoing.once('socket', socket => socket.once('secureConnect', () => clearTimeout(timer)));
        outgoing.once('close', () => clearTimeout(timer));
        outgoing.once('timeout', () => outgoing.destroy(downloadError('VIDEO_DOWNLOAD_TIMEOUT')));
        outgoing.once('error', error => {
          clearTimeout(timer);
          reject(error);
        });
        outgoing.end();
      });
    } catch (error) {
      if (agent) agent.destroy();
      signal.throwIfAborted();
      lastError = error instanceof Error && error.message === 'VIDEO_DOWNLOAD_TIMEOUT' ? error.message : 'VIDEO_DOWNLOAD_FAILED';
    }
  }
  throw downloadError(lastError);
}

/** Open a public URL using validated DNS addresses and recheck every redirect. */
export async function openPublicDownload(input: string, signal: AbortSignal, validateUrl?: (url: URL) => void) {
  let url: URL;
  try { url = new URL(input); } catch { throw downloadError('VIDEO_DOWNLOAD_URL_INVALID'); }
  for (let hop = 0; hop <= 5; hop++) {
    validateUrl?.(url);
    const response = await responseFor(url, signal);
    const status = response.statusCode ?? 0;
    if (redirects.has(status) && response.headers.location && hop < 5) {
      response.destroy();
      try { url = new URL(response.headers.location, url); }
      catch { throw downloadError('VIDEO_DOWNLOAD_URL_INVALID'); }
      continue;
    }
    if (status !== 200) {
      response.destroy();
      throw downloadError(status === 401 || status === 403 ? 'VIDEO_DOWNLOAD_FORBIDDEN' : 'VIDEO_DOWNLOAD_FAILED');
    }
    return response;
  }
  throw downloadError('VIDEO_DOWNLOAD_FAILED');
}

/** Download one direct media URL into a new private file. Link candidates share a byte budget. */
export function downloadVideo(input: string, target: string, signal: AbortSignal, budget?: DownloadBudget): Promise<void> {
  return downloadMedia(input,target,signal,budget);
}

export async function downloadMedia(input: string, target: string, signal: AbortSignal, budget?: DownloadBudget,
  validateUrl?: (url: URL) => void): Promise<void> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(60 * 60_000)]);
  const headerTimeout = new AbortController();
  const timer = budget && setTimeout(() => headerTimeout.abort(downloadError('VIDEO_DOWNLOAD_TIMEOUT')), 8_000);
  const response = await openPublicDownload(input, AbortSignal.any([deadline, headerTimeout.signal]),validateUrl)
    .finally(() => clearTimeout(timer));
  if (nonMediaMime.test(response.headers['content-type'] ?? '')) {
    response.destroy();
    throw downloadError('VIDEO_DOWNLOAD_NOT_MEDIA');
  }
  const length = response.headers['content-length'];
  const maxBytes = budget?.remaining ?? videoDownloadByteLimit;
  if (length !== undefined && (!/^\d+$/u.test(length) || Number(length) > maxBytes)) {
    response.destroy();
    throw downloadError('VIDEO_DOWNLOAD_TOO_LARGE');
  }
  let bytes = 0;
  let prefix = Buffer.alloc(0);
  const limit = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (budget) budget.remaining -= chunk.length;
      if (bytes > maxBytes) return callback(downloadError('VIDEO_DOWNLOAD_TOO_LARGE'));
      if (prefix.length < 128) {
        prefix = Buffer.concat([prefix, chunk.subarray(0, 128 - prefix.length)]);
        if (nonMediaPrefix.test(prefix.toString('utf8'))) return callback(downloadError('VIDEO_DOWNLOAD_NOT_MEDIA'));
      }
      callback(null, chunk);
    },
  });
  const file = await open(target, 'wx', 0o600).catch(error => {
    response.destroy();
    throw error;
  });
  try {
    await pipeline(response, limit, file.createWriteStream(), { signal: deadline });
    if (!bytes || (length !== undefined && bytes !== Number(length))) throw downloadError('VIDEO_DOWNLOAD_INCOMPLETE');
  } catch (error) {
    await file.close().catch(() => undefined);
    await unlink(target).catch(() => undefined);
    deadline.throwIfAborted();
    if (['ECONNRESET', 'ERR_STREAM_PREMATURE_CLOSE', 'EPIPE'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      throw downloadError('VIDEO_DOWNLOAD_INCOMPLETE');
    }
    throw error;
  } finally {
    await file.close().catch(() => undefined);
  }
}
