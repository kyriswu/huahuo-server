export const sources = { douyin: '抖音', xiaohongshu: '小红书', bilibili: 'B 站', wechat: '微信公众号', wechat_channels: '微信视频号' };
export type Source = keyof typeof sources;
export const sourceIds = Object.keys(sources) as Source[];
export const providerNames = { justone: 'JustOneAPI', tikhub: 'TikHub', dataxapi: 'DataXAPI' };
export type ProviderId = keyof typeof providerNames;
export const providerIds = Object.keys(providerNames) as ProviderId[];
export const providerKey = (source: Source) => 'linkProvider.' + source;

export const justOnePaths = {
  douyin: 'douyin/get-video-detail/v2',
  xiaohongshu: 'xiaohongshu/get-note-detail/v1',
  noteVideo: 'xiaohongshu/get-note-detail/v6',
  bilibili: 'bilibili/get-video-detail/v2',
  wechat_channels: 'weixin-channels/get-video-basic-info/v1',
  channelDownload: 'weixin-channels/get-video-download-url/v1',
  wechat: 'weixin/get-article-detail/v6',
};
export const tikHubPaths = {
  douyin: '/api/v1/douyin/web/fetch_one_video',
  douyinShare: '/api/v1/douyin/web/fetch_one_video_by_share_url',
  xiaohongshu: '/api/v1/xiaohongshu/web_v3/fetch_note_detail',
  bilibili: '/api/v1/bilibili/web/fetch_one_video',
  bilibiliPlay: '/api/v1/bilibili/web/fetch_video_playurl',
  wechat: '/api/v1/wechat_mp/v2/fetch_article_detail_h5',
};

export const dataXPaths = {
  douyin: '/v1/douyin/videos/get',
  xiaohongshu: '/v1/xiaohongshu/notes/get',
  noteVideo: '/v1/xiaohongshu/videos/get',
  bilibili: '/v1/bilibili/videos/media/get',
  wechat: '/v1/wechat_mp/articles/get',
  wechat_channels: '/v1/wechat_channels/videos/transcript/get',
};
export interface ProviderEndpoint { provider: ProviderId; source: Source; path: string; label: string }
export const endpoints: ProviderEndpoint[] = [
  ...sourceIds.map((source): ProviderEndpoint => ({
    provider:'dataxapi',source,path:dataXPaths[source],
    label:source==='bilibili'?'独立音轨（仅单 P）':source==='wechat_channels'?'视频逐字稿':'作品详情',
  })),
  {provider:'dataxapi',source:'xiaohongshu',path:dataXPaths.noteVideo,label:'视频详情'},
  ...sourceIds.flatMap((source): ProviderEndpoint[] => [
    {provider:'justone',source,path:'/api/'+justOnePaths[source],label:'作品详情'},
    ...(source === 'wechat_channels'
      ? [{provider:'justone' as const,source,path:'/api/'+justOnePaths.channelDownload,label:'视频下载地址'}]
      : source === 'wechat' ? [] : [{provider:'justone' as const,source,path:'/api/'+source+'/share-url-transfer/v1',label:'分享链接转换'}]),
    ...(source === 'xiaohongshu' ? [{provider:'justone' as const,source,path:'/api/'+justOnePaths.noteVideo,label:'视频补查'}] : []),
  ]),
  ...sourceIds.filter(source => source !== 'wechat_channels').map(source => ({provider:'tikhub' as const,source,path:tikHubPaths[source],label:'作品详情'})),
  {provider:'tikhub',source:'douyin',path:tikHubPaths.douyinShare,label:'分享链接详情'},
  {provider:'tikhub',source:'bilibili',path:tikHubPaths.bilibiliPlay,label:'分 P 播放地址'},
];
export const candidates = (source: Source) => providerIds.filter(provider =>
  endpoints.some(endpoint => endpoint.source === source && endpoint.provider === provider));
export type RecordCall = (path: string, outcome: 'success' | 'failed' | 'restricted') => void;
