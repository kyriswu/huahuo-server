import { DomainError } from '../domain-error.js';

const shortHosts = {
  xiaohongshu: ['xhslink.cn', 'xhslink.com', 'www.xhslink.com'],
  bilibili: ['b23.tv'],
  douyin: ['v.douyin.com'],
} as const;

export function isPlatformShortHost(platform: keyof typeof shortHosts, hostname: string): boolean {
  return (shortHosts[platform] as readonly string[]).includes(hostname);
}

const hosts = {
  xiaohongshu: ['www.xiaohongshu.com', 'xiaohongshu.com', ...shortHosts.xiaohongshu],
  bilibili: ['www.bilibili.com', 'm.bilibili.com', 'bilibili.com', ...shortHosts.bilibili],
  douyin: ['www.douyin.com', 'douyin.com', 'www.iesdouyin.com', ...shortHosts.douyin],
  wechat: ['mp.weixin.qq.com'],
  wechat_channels: ['weixin.qq.com', 'channels.weixin.qq.com'],
  xiaoyuzhou: ['www.xiaoyuzhoufm.com', 'xiaoyuzhoufm.com'],
} as const;
export type Platform = keyof typeof hosts | 'huahuo';
export function linkPlatformForUrl(input: string, huahuoHost?: string): Platform | undefined {
  const url = URL.parse(input);
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.port || url.username || url.password) return;
  for (const [platform, domains] of Object.entries(hosts)) {
    if (!(domains as readonly string[]).includes(url.hostname)) continue;
    if (platform === 'wechat_channels') {
      const video = url.hostname === 'weixin.qq.com'
        ? /^\/sph\/[\w-]+\/?$/u.test(url.pathname)
        : /^\/(?:finder-preview|web)\/pages\/(?:feed|sph|qrcode)\/?$/u.test(url.pathname) && !!url.search;
      if (!video) return;
    }
    return platform as Platform;
  }
  if (huahuoHost && url.hostname === huahuoHost) return 'huahuo';
}

export function identifyPlatform(input: string, huahuoHost?: string): Platform {
  const platform = linkPlatformForUrl(input, huahuoHost);
  if (!platform) throw new LinkError('LINK_UNSUPPORTED');
  return platform;
}

const errors = {
  LINK_UNSUPPORTED: [400, '不支持该链接'],
  LINK_SOURCE_UNAVAILABLE: [503, '此来源暂不可导入'],
  LINK_PROVIDER_UNAVAILABLE: [503, '解析服务暂不可用'],
  LINK_ACCESS_UNKNOWN: [422, '暂无法确认内容可导入'],
  LINK_PAID_CONTENT: [422, '付费内容不可导入'],
  LINK_PRIVATE: [403, '内容访问受限'],
  LINK_DELETED: [404, '内容已失效'],
  LINK_MEDIA_URL_UNAVAILABLE: [422, '来源未提供可用的媒体直链'],
  LINK_PART_MEDIA_UNAVAILABLE: [422, '来源未提供部分分 P 的音轨或视频地址'],
  LINK_ASR_UNAVAILABLE: [503, '暂不可转写'],
  LINK_EXTRACTION_TIMEOUT: [504, '链接解析超时'],
  LINK_MEDIA_PREPARATION_TIMEOUT: [504, '视频下载或音频提取超时'],
} as const;
const mediaFailureMessages = {
  VIDEO_DOWNLOAD_ADDRESS_INVALID: '视频来源地址不支持下载',
  VIDEO_DOWNLOAD_URL_INVALID: '视频下载地址无效',
  VIDEO_DOWNLOAD_FAILED: '从来源下载视频失败',
  VIDEO_DOWNLOAD_FORBIDDEN: '媒体来源拒绝了下载请求',
  VIDEO_DOWNLOAD_NOT_MEDIA: '来源返回了网页或其他非媒体内容',
  VIDEO_DOWNLOAD_TIMEOUT: '视频下载超时',
  VIDEO_DOWNLOAD_INCOMPLETE: '视频下载中断，文件不完整',
  VIDEO_DOWNLOAD_TOO_LARGE: '媒体下载超过 2 GiB 上限',
  AUDIO_OUTPUT_SIZE_INVALID: '提取的音频大小不符合要求',
  AUDIO_EXTRACTION_FAILED: '无法从取得的媒体文件中解码音轨',
  AUDIO_EXTRACTOR_UNAVAILABLE: '音频提取服务暂不可用',
  INSUFFICIENT_CREDITS: '积分不足，无法转写视频',
  FUNASR_NO_SPEECH: '音轨中未识别到可转写的语音',
  FUNASR_COMPUTE_TIMEOUT: '等待转写服务超时',
  FUNASR_TASK_TIMEOUT: '音频转写超时',
  FUNASR_RESOURCE_UNAVAILABLE: '待转写的音频文件不可用',
  FUNASR_TRANSCRIPTION_FAILED: '音频转写失败',
  LINK_TRANSCRIPTION_FAILED: '音频转写未完成',
} as const;
export function linkFailureMessage(code: string): string {
  if (Object.hasOwn(errors, code)) return errors[code as keyof typeof errors][1];
  if (Object.hasOwn(mediaFailureMessages, code)) return mediaFailureMessages[code as keyof typeof mediaFailureMessages];
  return '链接导入失败';
}
export class LinkError extends DomainError {
  readonly userMessage: string;
  constructor(code: keyof typeof errors) {
    super(errors[code][0], code);
    this.userMessage = errors[code][1];
  }
}

/** URLs within one rendition are mirrors. Signed addresses are only used in the current attempt. */
export interface LinkMediaSource { urls: string[] }
export type LinkNode =
  | { kind: 'markdown'; value: string }
  | { kind: 'transcript'; value: string }
  | { kind: 'media'; id: string; title?: string; url?: string; sources?: LinkMediaSource[]; format: 'audio' | 'video' };
export interface ResolvedLink { platform: Platform; title: string; nodes: LinkNode[] }

/** Persist only the provider's opaque continuation, never its API key or signed URLs. */
export interface LinkTranscriptState {
  provider: 'dataxapi'; platform: 'wechat_channels'; job?: string; poll: number; started: number;
}
export interface LinkResolutionRun {
  taskId: string;
  transcript?: LinkTranscriptState;
  admit: (state: LinkTranscriptState) => Promise<void>;
}
export class LinkTranscriptPending extends Error {
  constructor(readonly state: LinkTranscriptState, readonly delayMs: number) {
    super('LINK_TRANSCRIPT_PENDING');
  }
}

// Normalize before handing a provider-supplied URL to an extractor which also accepts local paths.
export function mediaUrl(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 8192 || !/^https?:\/\//iu.test(value)) return;
  const url = URL.parse(value);
  if (url && url.hostname && !url.port && !url.username && !url.password) return url.href;
}

export function renderLink({ platform, title, nodes }: ResolvedLink, transcripts: ReadonlyMap<number, string>) {
  const sections: string[] = [];
  let contentType: 'article' | 'video' | 'audio' = 'article';
  for (const [index, node] of nodes.entries()) {
    if (node.kind === 'transcript') {
      if (!node.value.trim()) throw new LinkError('LINK_ACCESS_UNKNOWN');
      contentType = 'video';
      sections.push(plainText(node.value));
      continue;
    }
    if (node.kind === 'markdown') {
      sections.push(node.value);
      continue;
    }
    const transcript = transcripts.get(index);
    if (!transcript?.trim()) throw new LinkError('LINK_ACCESS_UNKNOWN');
    contentType = node.format;
    if (node.title) sections.push('## ' + plainText(node.title));
    sections.push(plainText(transcript));
  }
  const markdown = sections.filter(Boolean).join('\n\n').trim();
  if (!markdown || !title.trim()) throw new LinkError('LINK_ACCESS_UNKNOWN');
  return { platform, title: [...title.trim()].slice(0, 240).join(''), contentType, markdown };
}
export interface LinkProvider {
  resolve(platform: Platform, url: string, signal: AbortSignal, partIndex?: number, run?: LinkResolutionRun):
    Promise<Omit<ResolvedLink,'platform'> & { resolvedPart?: number }>;
}
export class LinkExtractor {
  constructor(private readonly provider: LinkProvider, private readonly options: {
    huahuoHost?: string; huahuo?: LinkProvider; xiaoyuzhou?: LinkProvider;
  } = {}) {}

  async resolve(url: string, signal: AbortSignal, partIndex?: number, run?: LinkResolutionRun): Promise<ResolvedLink> {
    signal.throwIfAborted();
    const platform = identifyPlatform(url, this.options.huahuoHost);
    const adapter = platform === 'huahuo' || platform === 'xiaoyuzhou' ? this.options[platform] : this.provider;
    if (!adapter) throw new LinkError('LINK_SOURCE_UNAVAILABLE');
    const { title, nodes, resolvedPart } = await adapter.resolve(platform, url, signal, partIndex, run);
    signal.throwIfAborted();
    if (!title.trim() || !nodes.length) throw new LinkError('LINK_ACCESS_UNKNOWN');
    // A provider with per-CID playback can defer signed URLs for other parts.
    if (resolvedPart !== undefined && (platform !== 'bilibili' || resolvedPart !== partIndex || !nodes[resolvedPart])) {
      throw new LinkError('LINK_ACCESS_UNKNOWN');
    }
    for (const [index,node] of nodes.entries()) {
      if (resolvedPart !== undefined && index !== resolvedPart) continue;
      if (node.kind === 'media' && !mediaUrl(node.url)) {
        throw new LinkError(platform === 'bilibili' && nodes.length > 1 ? 'LINK_PART_MEDIA_UNAVAILABLE' : 'LINK_MEDIA_URL_UNAVAILABLE');
      }
    }
    return { platform, title: [...title.trim()].slice(0, 240).join(''), nodes };
  }

  async extract(url: string, signal: AbortSignal, run?: LinkResolutionRun) {
    const resolved = await this.resolve(url, signal, undefined, run);
    if (resolved.nodes.some(node => node.kind === 'media')) throw new LinkError('LINK_ASR_UNAVAILABLE');
    return renderLink(resolved, new Map());
  }
}

export function plainText(value: string): string {
  return value.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;')
    .replace(/[\\`*_{}[\]()#+.!|~-]/gu, '\\$&');
}
export function imageMarkdown(value: string, alt = ''): string {
  let url: URL;
  try { url = new URL(value); } catch { return ''; }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) return '';
  return '![' + plainText(alt.replace(/\s+/gu, ' ')) + '](<' + url.href.replace(/</gu,'%3C').replace(/>/gu,'%3E') + '>)';
}
