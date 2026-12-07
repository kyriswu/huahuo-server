import { lookup } from 'node:dns/promises';
import { open, unlink } from 'node:fs/promises';
import { Agent as HttpAgent, request as httpRequest, type IncomingMessage } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import ipaddr from 'ipaddr.js';
import { getProxyForUrl } from 'proxy-from-env';

const maxBytes = 2 * 1024 * 1024 * 1024;
const redirects = new Set([301, 302, 303, 307, 308]);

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
  const proxy = getProxyForUrl(url.href);
  const originalHost = url.hostname.replace(/^\[|\]$/gu, '');
  for (const address of addresses) {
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
          headers: { host: url.host, 'accept-encoding': 'identity' },
        }, resolve);
        outgoing.once('timeout', () => outgoing.destroy(downloadError('VIDEO_DOWNLOAD_TIMEOUT')));
        outgoing.once('error', reject);
        outgoing.end();
      });
    } catch {
      if (agent) agent.destroy();
      signal.throwIfAborted();
    }
  }
  throw downloadError('VIDEO_DOWNLOAD_FAILED');
}

/** Download one direct media URL into a new private file. */
export async function downloadVideo(input: string, target: string, signal: AbortSignal): Promise<void> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(60 * 60_000)]);
  let url: URL;
  try { url = new URL(input); } catch { throw downloadError('VIDEO_DOWNLOAD_URL_INVALID'); }
  for (let hop = 0; hop <= 5; hop++) {
    const response = await responseFor(url, deadline);
    const status = response.statusCode ?? 0;
    if (redirects.has(status) && response.headers.location && hop < 5) {
      response.destroy();
      try { url = new URL(response.headers.location, url); }
      catch { throw downloadError('VIDEO_DOWNLOAD_URL_INVALID'); }
      continue;
    }
    if (status !== 200) {
      response.destroy();
      throw downloadError('VIDEO_DOWNLOAD_FAILED');
    }
    const length = response.headers['content-length'];
    if (length !== undefined && (!/^\d+$/u.test(length) || Number(length) > maxBytes)) {
      response.destroy();
      throw downloadError('VIDEO_DOWNLOAD_TOO_LARGE');
    }
    let bytes = 0;
    const limit = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        bytes += chunk.length;
        callback(bytes > maxBytes ? downloadError('VIDEO_DOWNLOAD_TOO_LARGE') : null, chunk);
      },
    });
    const file = await open(target, 'wx', 0o600).catch(error => {
      response.destroy();
      throw error;
    });
    try {
      await pipeline(response, limit, file.createWriteStream(), { signal: deadline });
      if (bytes === 0 || (length !== undefined && bytes !== Number(length))) {
        throw downloadError('VIDEO_DOWNLOAD_INCOMPLETE');
      }
    } catch (error) {
      await file.close().catch(() => undefined);
      await unlink(target).catch(() => undefined);
      throw error;
    } finally {
      await file.close().catch(() => undefined);
    }
    return;
  }
  throw downloadError('VIDEO_DOWNLOAD_FAILED');
}
