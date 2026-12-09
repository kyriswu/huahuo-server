import { describe, expect, it, vi } from 'vitest';
import { XiaoyuzhouAdapter } from '../../src/integrations/xiaoyuzhou.js';
import { LinkExtractor, renderLink } from '../../src/lib/link-extraction/index.js';

const id = '69f0d90f740bacea8777122d';
const url = `https://www.xiaoyuzhoufm.com/episode/${id}`;
const audio = 'https://media.xyzcdn.net/fixture/episode.m4a';
const title = '节目标题';
const episode = {
  eid: id, type: 'EPISODE', status: 'NORMAL', payType: 'FREE', isPrivateMedia: false, title,
  media: { mimeType: 'audio/mp4', source: { mode: 'PUBLIC', url: audio } },
  shownotes: '节目说明', description: '节目摘要', comments: ['评论'],
  video: { url: 'https://media.xyzcdn.net/fixture/episode.mp4' },
};

function page(value: Record<string, unknown> = episode) {
  const payload = JSON.stringify({ props: { pageProps: { statusCode: 200, episode: value } } });
  return new Response(`<html><body><p>页面正文</p><script type="application/json" id="__NEXT_DATA__">${payload}</script></body></html>`);
}

describe('Xiaoyuzhou public episode links', () => {
  it('uses the public share page and produces audio-only content even for a video podcast', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(page());
    const otherProvider = { resolve: vi.fn() };
    const extractor = new LinkExtractor(otherProvider, { xiaoyuzhou: new XiaoyuzhouAdapter(fetchImpl) });
    const resolved = await extractor.resolve(`https://xiaoyuzhoufm.com/episode/${id}/?share=ignored`, new AbortController().signal);
    expect(resolved).toEqual({ platform: 'xiaoyuzhou', title, nodes: [{ kind: 'media', format: 'audio', id, url: audio }] });
    expect(renderLink(resolved, new Map([[0, '实际语音转写']]))).toEqual({
      platform: 'xiaoyuzhou', title, contentType: 'audio', markdown: '实际语音转写',
    });
    expect(fetchImpl).toHaveBeenCalledExactlyOnceWith(url, expect.objectContaining({
      credentials: 'omit', redirect: 'error', headers: { accept: 'text/html', 'user-agent': 'Huahuo-Server' },
    }));
    expect(otherProvider.resolve).not.toHaveBeenCalled();
  });

  it('uses the public audio enclosure when a separate video source is present', async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(page({
      ...episode, media: { mimeType: 'video/mp4', source: { mode: 'PUBLIC', url: episode.video.url } }, enclosure: { url: audio },
    }));
    const result = await new XiaoyuzhouAdapter(fetchImpl).resolve('xiaoyuzhou', url, new AbortController().signal);
    expect(result.nodes).toEqual([{ kind: 'media', format: 'audio', id, url: audio }]);
  });

  it.each([
    [{ isPrivateMedia: true }, 'LINK_PRIVATE'],
    [{ payType: 'PAID' }, 'LINK_PAID_CONTENT'],
    [{ eid: 'another-episode' }, 'LINK_ACCESS_UNKNOWN'],
    [{ media: undefined }, 'LINK_MEDIA_URL_UNAVAILABLE'],
    [{ media: { mimeType: 'video/mp4', source: { mode: 'PUBLIC', url: episode.video.url } } }, 'LINK_MEDIA_URL_UNAVAILABLE'],
    [{ media: undefined, enclosure: { url: 'file:///fixture/episode.m4a' } }, 'LINK_MEDIA_URL_UNAVAILABLE'],
  ] as const)('rejects inaccessible or unusable episode metadata %j', async (fields, code) => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(page({ ...episode, ...fields }));
    await expect(new XiaoyuzhouAdapter(fetchImpl).resolve('xiaoyuzhou', url, new AbortController().signal)).rejects.toMatchObject({ code });
  });

  it.each([[404, 'LINK_DELETED'], [429, 'LINK_PROVIDER_UNAVAILABLE'], [503, 'LINK_PROVIDER_UNAVAILABLE']] as const)(
    'maps upstream HTTP %i', async (status, code) => {
      const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status }));
      await expect(new XiaoyuzhouAdapter(fetchImpl).resolve('xiaoyuzhou', url, new AbortController().signal)).rejects.toMatchObject({ code });
    },
  );

  it('rejects podcast indexes without making a platform request', async () => {
    const fetchImpl = vi.fn<typeof fetch>();
    const podcastUrl = `https://www.xiaoyuzhoufm.com/podcast/${id}`;
    await expect(new XiaoyuzhouAdapter(fetchImpl).resolve('xiaoyuzhou', podcastUrl, new AbortController().signal))
      .rejects.toMatchObject({ code: 'LINK_UNSUPPORTED' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
