import { parse, type DefaultTreeAdapterTypes } from 'parse5';
import { LinkError, linkPlatformForUrl, mediaUrl, type LinkProvider, type Platform, type ResolvedLink } from '../lib/link-extraction/index.js';
import { readTextResponse, ServiceHttpError } from './http-client.js';

const pageOrigin = 'https://www.xiaoyuzhoufm.com';
const maxPageBytes = 4 * 1024 * 1024;

function object(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function nextPageProps(html: string) {
  const nodes: DefaultTreeAdapterTypes.ChildNode[] = parse(html).childNodes.slice();
  while (nodes.length) {
    const node = nodes.pop();
    if (!node || !('tagName' in node)) continue;
    if (node.tagName === 'script' && node.attrs.some(attr => attr.name === 'id' && attr.value === '__NEXT_DATA__')) {
      const text = node.childNodes.find(child => child.nodeName === '#text');
      if (!text || !('value' in text)) break;
      try {
        const data = object(JSON.parse(text.value));
        return object(object(data.props).pageProps);
      } catch {
        break;
      }
    }
    for (const child of node.childNodes) nodes.push(child);
  }
  throw new LinkError('LINK_ACCESS_UNKNOWN');
}

function assertPageStatus(status: unknown) {
  if (status === 404 || status === 410) throw new LinkError('LINK_DELETED');
  if (status === 401 || status === 403) throw new LinkError('LINK_PRIVATE');
  if (typeof status === 'number' && status !== 200) throw new LinkError('LINK_PROVIDER_UNAVAILABLE');
}

export class XiaoyuzhouAdapter implements LinkProvider {
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}

  async resolve(platform: Platform, url: string, signal: AbortSignal): Promise<Omit<ResolvedLink, 'platform'>> {
    if (platform !== 'xiaoyuzhou' || linkPlatformForUrl(url) !== platform) throw new LinkError('LINK_UNSUPPORTED');
    const episodeId = /^\/episode\/([a-f\d]{24})\/?$/iu.exec(new URL(url).pathname)?.[1]?.toLowerCase();
    if (!episodeId) throw new LinkError('LINK_UNSUPPORTED');

    const page = await this.loadPage(episodeId, signal);
    assertPageStatus(page.statusCode);
    const episode = object(page.episode);
    if (episode.eid !== episodeId || episode.type !== 'EPISODE') throw new LinkError('LINK_ACCESS_UNKNOWN');
    const media = object(episode.media);
    const source = object(media.source);
    if (typeof episode.payType === 'string' && episode.payType !== 'FREE') throw new LinkError('LINK_PAID_CONTENT');
    if (episode.isPrivateMedia === true || (source.mode && source.mode !== 'PUBLIC')) throw new LinkError('LINK_PRIVATE');
    if (episode.status !== 'NORMAL' || episode.payType !== 'FREE' || (episode.isPrivateMedia !== false && source.mode !== 'PUBLIC')) {
      throw new LinkError('LINK_ACCESS_UNKNOWN');
    }
    const audioSource = source.mode === 'PUBLIC' && typeof media.mimeType === 'string' && /^audio\//iu.test(media.mimeType)
      ? source.url : undefined;
    const audioUrl = [audioSource, object(episode.enclosure).url].map(mediaUrl).find(value => value?.startsWith('https://'));
    if (!audioUrl) throw new LinkError('LINK_MEDIA_URL_UNAVAILABLE');
    const title = (typeof episode.title === 'string' && episode.title.trim()) || '小宇宙播客';
    return { title, nodes: [{ kind: 'media', format: 'audio', id: episodeId, url: audioUrl }] };
  }

  private async loadPage(episodeId: string, signal: AbortSignal) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(12_000)]);
    let response: Response | undefined;
    try {
      response = await this.fetchImpl(`${pageOrigin}/episode/${episodeId}`, {
        headers: { accept: 'text/html', 'user-agent': 'Huahuo-Server' },
        credentials: 'omit', redirect: 'error', signal: deadline,
      });
      assertPageStatus(response.status);
      return nextPageProps(await readTextResponse(response, maxPageBytes));
    } catch (error) {
      signal.throwIfAborted();
      if (deadline.aborted) throw new LinkError('LINK_EXTRACTION_TIMEOUT');
      if (error instanceof LinkError) throw error;
      if (error instanceof ServiceHttpError) throw new LinkError('LINK_ACCESS_UNKNOWN');
      throw new LinkError('LINK_PROVIDER_UNAVAILABLE');
    } finally {
      await response?.body?.cancel().catch(() => undefined);
    }
  }
}
