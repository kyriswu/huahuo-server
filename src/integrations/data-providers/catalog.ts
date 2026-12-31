export const sources = { douyin: '抖音', xiaohongshu: '小红书', bilibili: 'B 站', wechat: '微信公众号', wechat_channels: '微信视频号' };
export type Source = keyof typeof sources;
export const sourceIds = Object.keys(sources) as Source[];
export const providerNames = { justone: 'JustOneAPI', tikhub: 'TikHub', dataxapi: 'DataXAPI' };
export type ProviderId = keyof typeof providerNames;
export const providerIds = Object.keys(providerNames) as ProviderId[];
export const providerKey = (source: Source) => 'linkProvider.' + source;

export const justOneSearch = {
  douyin:'/api/douyin/search-video/v4',
  xiaohongshu:'/api/xiaohongshu/search-note/v2',
  bilibili:'/api/bilibili/search-video/v2',
};
export const tikHubCollection = {
  douyinSearch:'/api/v1/douyin/search/fetch_video_search_v2',
  douyinDetail:'/api/v1/douyin/app/v3/fetch_one_video',
  noteSearch:'/api/v1/xiaohongshu/app_v2/search_notes',
  noteDetail:'/api/v1/xiaohongshu/app_v2/get_note_detail',
  noteVideoDetail:'/api/v1/xiaohongshu/app_v2/get_video_note_detail',
  biliSearch:'/api/v1/bilibili/app/fetch_search_by_type',
  biliDetail:'/api/v1/bilibili/app/fetch_one_video',
  biliSinglePlay:'/api/v1/bilibili/web/fetch_video_play_info',
};
export const transferPath = (source:Source) => source+'/share-url-transfer/v1';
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
export const dataXSearch = {
  douyin:'/v1/douyin/videos/search', xiaohongshu:'/v1/xiaohongshu/notes/search', bilibili:'/v1/bilibili/videos/search',
};
// Published USD prices also bound each collection request via X-Max-Price.
export const dataXPrices:ReadonlyMap<string,string>=new Map([
  [dataXSearch.douyin,'0.020'],[dataXPaths.douyin,'0.002'],
  [dataXSearch.xiaohongshu,'0.020'],[dataXPaths.xiaohongshu,'0.020'],[dataXPaths.noteVideo,'0.020'],
  [dataXSearch.bilibili,'0.002'],[dataXPaths.bilibili,'0.002'],
]);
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
      : source === 'wechat' ? [] : [{provider:'justone' as const,source,path:'/api/'+transferPath(source),label:'分享链接转换'}]),
    ...(source === 'xiaohongshu' ? [{provider:'justone' as const,source,path:'/api/'+justOnePaths.noteVideo,label:'视频补查'}] : []),
  ]),
  ...sourceIds.filter(source => source !== 'wechat_channels').map(source => ({provider:'tikhub' as const,source,path:tikHubPaths[source],label:'作品详情'})),
  {provider:'tikhub',source:'douyin',path:tikHubPaths.douyinShare,label:'分享链接详情'},
  {provider:'tikhub',source:'bilibili',path:tikHubPaths.bilibiliPlay,label:'分 P 播放地址'},
];
export type RecordCall = (path: string, outcome: 'success' | 'failed' | 'restricted', elapsedMs?:number) => void;
export type RecordAccess = (source: Source, provider: ProviderId, path: string, outcome: 'success' | 'failed', elapsedMs?:number) => void;

// A physical endpoint may implement several business capabilities. Keep paths
// static and allow admin writes to select only registered implementations.
export const modules = {collection:'内容采集',import:'链接解析',access:'链接管理'};
export const capabilities = {search:'关键词搜索',detail:'作品详情',media:'独立取流',resolve:'资产导入',share:'获取原文链接'};
export type ModuleId = keyof typeof modules;
export type Capability = keyof typeof capabilities;
export interface Operation extends ProviderEndpoint {
  module: ModuleId;
  capability: Capability;
  method: 'GET'|'POST';
}

const collection:Operation[] = [];
function register(source:Source, provider:ProviderId, capability:'search'|'detail'|'media', path:string,
  label:string=capabilities[capability],method:Operation['method']='GET') {
  collection.push({module:'collection',source,provider,capability,path,label,method});
}
for (const source of ['xiaohongshu','douyin','bilibili'] as const) {
  register(source,'justone','search',justOneSearch[source]);
  register(source,'justone','detail','/api/'+justOnePaths[source]);
}
register('xiaohongshu','justone','detail','/api/'+justOnePaths.noteVideo,'视频补查');
register('xiaohongshu','tikhub','search',tikHubCollection.noteSearch);
register('xiaohongshu','tikhub','detail',tikHubCollection.noteDetail);
register('xiaohongshu','tikhub','detail',tikHubCollection.noteVideoDetail,'视频补查');
register('douyin','tikhub','search',tikHubCollection.douyinSearch,'关键词搜索','POST');
register('douyin','tikhub','detail',tikHubCollection.douyinDetail);
register('bilibili','tikhub','search',tikHubCollection.biliSearch);
register('bilibili','tikhub','detail',tikHubCollection.biliDetail);
register('bilibili','tikhub','media',tikHubCollection.biliSinglePlay,'单 P 取流');
register('bilibili','tikhub','media',tikHubPaths.bilibiliPlay,'分 P 取流');
for (const source of ['xiaohongshu','douyin','bilibili'] as const) register(source,'dataxapi','search',dataXSearch[source]);
register('douyin','dataxapi','detail',dataXPaths.douyin);
register('xiaohongshu','dataxapi','detail',dataXPaths.xiaohongshu,'笔记详情');
register('xiaohongshu','dataxapi','detail',dataXPaths.noteVideo,'视频笔记详情');
register('bilibili','dataxapi','media',dataXPaths.bilibili,'独立音轨（仅单 P）');

export const operations:Operation[] = [
  ...collection,
  ...endpoints.map((item):Operation => ({...item,module:'import',capability:'resolve',
    method:item.path===tikHubPaths.wechat?'POST':'GET'})),
  // Sharing must be explicitly supported. A new search or detail adapter
  // cannot implicitly become a supplier for WebView links.
  ...(['justone','tikhub'] as const).flatMap((provider):Operation[]=>[
    {module:'access',provider,source:'xiaohongshu',method:'GET',capability:'share',
      path:provider==='justone'?'/api/'+justOnePaths.xiaohongshu:tikHubCollection.noteDetail,label:'按笔记 ID 查询标题'},
    {module:'access',provider,source:'xiaohongshu',method:'GET',capability:'share',
      path:provider==='justone'?justOneSearch.xiaohongshu:tikHubCollection.noteSearch,label:'按标题查找原文'},
    {module:'access',provider,source:'douyin',method:'GET',capability:'share',
      path:provider==='justone'?'/api/'+justOnePaths.douyin:tikHubPaths.douyin,label:'按作品 ID 获取分享链接'},
  ]),
];
export const vendorsFor = (source:Source, capability:Capability) => providerIds.filter(provider =>
  operations.some(item=>item.source===source && item.capability===capability && item.provider===provider));
export const candidates = (source:Source) => vendorsFor(source,'resolve');

// Health belongs to a physical endpoint, even when several modules use it.
export function endpointId({provider,method,path}: Pick<Operation,'provider'|'method'|'path'>) {
  return provider + ':' + method + ':' + path;
}
export const registeredEndpoints = new Map(operations.map(op => [endpointId(op),op]));
