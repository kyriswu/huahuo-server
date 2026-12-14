import { identifyPlatform, isPlatformShortHost, LinkError } from '../../lib/link-extraction/index.js';

const workIds = {
  xiaohongshu:/\/(?:explore|discovery\/item)\/([a-f\d]{24})(?:\/|$)/iu,
  bilibili:/\/video\/(BV[\da-zA-Z]+)(?:\/|$)/u,
  douyin:/\/(?:video|note|slides)\/(\d+)(?:\/|$)/u,
};
export function redirectWorkId(platform: keyof typeof workIds, target: URL) {
  try {
    if (identifyPlatform(target.href) === platform) {
      return isPlatformShortHost(platform,target.hostname) ? undefined : workIds[platform].exec(target.pathname)?.[1];
    }
  } catch (error) {
    if (!(error instanceof LinkError)) throw error;
  }
  throw new LinkError('LINK_ACCESS_UNKNOWN');
}

// Read only the platform's first response. Do not send provider credentials or trace headers.
async function firstRedirect(url: URL, signal: AbortSignal, fetchImpl: typeof fetch): Promise<URL | undefined> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(4000)]);
  let response: Response | undefined;
  try {
    response = await fetchImpl(url, {method:'GET',redirect:'manual',credentials:'omit',signal:deadline});
    const location = response.headers.get('location');
    if ([301,302,303,307,308].includes(response.status) && location) return new URL(location,url);
  } catch {
    signal.throwIfAborted();
    // A malformed Location, short timeout or network failure can use the provider resolver.
  } finally {
    await response?.body?.cancel().catch(() => undefined);
  }
}

export async function localWorkId(platform: keyof typeof workIds, original: string, signal: AbortSignal, fetchImpl: typeof fetch) {
  if (identifyPlatform(original) !== platform) throw new LinkError('LINK_UNSUPPORTED');
  const source = new URL(original);
  const pattern = workIds[platform];
  if (isPlatformShortHost(platform,source.hostname)) {
    const target = await firstRedirect(source,signal,fetchImpl);
    if (target) {
      const id = redirectWorkId(platform,target);
      if (id) return id;
    }
  } else {
    const id = pattern.exec(source.pathname)?.[1];
    if (id) return id;
  }
}
