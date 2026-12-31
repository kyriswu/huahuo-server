import { ProviderClient } from '../../src/integrations/data-providers/request.js';
import { describe, expect, it, vi } from 'vitest';
import { identifyPlatform, linkFailureMessage, LinkExtractor, renderLink, type LinkProvider } from '../../src/lib/link-extraction/index.js';
import { JustOneApiAdapter } from '../../src/integrations/justone-api.js';

const signal = () => AbortSignal.timeout(5000);
const articleUrl = 'https://mp.weixin.qq.com/s/id?source=share';
function adapter(...results: unknown[]) {
  const fetchImpl = vi.fn(async () => Response.json({code:0,data:results.shift()}));
  return {fetchImpl,extractor:new LinkExtractor(new JustOneApiAdapter(new ProviderClient('justone','fixture',fetchImpl)))};
}

describe('link extraction', () => {
  it('matches whole hostnames without a network request', () => {
    expect(identifyPlatform('https://b23.tv/example')).toBe('bilibili');
    expect(identifyPlatform('https://xhslink.com/example')).toBe('xiaohongshu');
    expect(identifyPlatform('https://v.douyin.com/example')).toBe('douyin');
    expect(() => identifyPlatform('https://mp.weixin.qq.com.example.org/s')).toThrow('LINK_UNSUPPORTED');
    expect(() => identifyPlatform('https://id@mp.weixin.qq.com/s')).toThrow('LINK_UNSUPPORTED');
  });
  it('retains mixed article order, omits missing covers and never calls ASR', async () => {
    const {fetchImpl,extractor} = adapter({title:'文章',html:'<p>段 A</p><video src="https://media.example/a.mp4"></video><img data-src="https://img.example/a.jpg"><video poster="https://img.example/b.jpg"></video><p>段 B</p><script>noise</script>'});
    const result = await extractor.extract(articleUrl,signal());
    expect(result.markdown).toBe('段 A\n\n![](<https://img.example/a.jpg>)![](<https://img.example/b.jpg>)\n\n段 B');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect(new URL((fetchImpl.mock.calls[0] as unknown as [URL])[0]).searchParams.get('articleUrl')).toBe(articleUrl);
  });
  it('requires transcription for a video-only article and rejects paid previews before saving', async () => {
    const video = adapter({title:'视频',html:'<section><video poster="https://img.example/cover"></video></section>'});
    await expect(video.extractor.extract(articleUrl,signal())).rejects.toMatchObject({code:'LINK_MEDIA_URL_UNAVAILABLE'});
    const preview = adapter({title:'试读',html:'<mp-pay-preview><p>试读片段</p></mp-pay-preview>'});
    await expect(preview.extractor.extract(articleUrl,signal())).rejects.toMatchObject({code:'LINK_PAID_CONTENT'});
  });
  it.each([
    ['xiaohongshu','https://xhslink.cn/o/2bAkESpPg3C','https://www.xiaohongshu.com/discovery/item/6b043504000000001f016668','noteId','6b043504000000001f016668'],
    ['douyin','https://v.douyin.com/_89n-5G2ZuQ/','https://www.iesdouyin.com/share/video/7703532570956352778/','videoId','7703532570956352778'],
    ['bilibili','https://b23.tv/p8tN7iB','https://www.bilibili.com/video/BV1XJxf69Ed3?p=2','bvid','BV1XJxf69Ed3'],
  ])('extracts the %s work ID from the first redirect without following it', async (_platform,original,target,key,id) => {
    const fetchImpl=vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null,{status:302,headers:{location:target}}))
      .mockResolvedValueOnce(Response.json({code:1}));
    const extractor=new LinkExtractor(new JustOneApiAdapter(new ProviderClient('justone','fixture',fetchImpl)));
    await expect(extractor.extract(original,signal())).rejects.toMatchObject({code:'LINK_PROVIDER_UNAVAILABLE'});
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const [first,init]=fetchImpl.mock.calls[0]!;
    const [detail]=fetchImpl.mock.calls[1]!;
    expect(String(first)).toBe(original);
    expect(init).toMatchObject({method:'GET',redirect:'manual',credentials:'omit'});
    expect(init?.headers).toBeUndefined();
    const request=new URL(String(detail));
    expect(request.hostname).toBe('api.justoneapi.com');
    expect(request.searchParams.get(key)).toBe(id);
  });

  it.each([200,302])('falls back to the provider when a %i response has no usable destination',async status=>{
    const id='1234567890abcdef12345678', original='https://xhslink.com/share?from=app';
    const fetchImpl=vi.fn<typeof fetch>()
      .mockResolvedValueOnce(new Response(null,{status,headers:status===302?{location:'/intermediate'}:{}}))
      .mockResolvedValueOnce(Response.json({code:0,data:{redirect_url:'https://www.xiaohongshu.com/explore/'+id}}))
      .mockResolvedValueOnce(Response.json({code:0,data:[{note_list:[{id,title:'图文',desc:'正文',type:'normal',images_list:[{url:'https://img.example/a'}]}]}]}));
    const extractor=new LinkExtractor(new JustOneApiAdapter(new ProviderClient('justone','fixture',fetchImpl)));
    expect(await extractor.extract(original,signal())).toMatchObject({title:'图文',markdown:'正文\n\n![](<https://img.example/a>)'});
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    const transfer=new URL(String(fetchImpl.mock.calls[1]![0]));
    expect(transfer.pathname).toBe('/api/xiaohongshu/share-url-transfer/v1');
    expect(transfer.searchParams.get('shareUrl')).toBe(original);
  });

  it.each([
    '', '#旅行[话题]# #随手拍', '#旅行#\n#随手拍',
    '#旅行[话题]# 今天去了海边', '#旅行 我去了海边',
  ])('preserves the caption and original image order in a Xiaohongshu gallery (%s)',async desc=>{
    const id='1234567890abcdef12345678';
    const {extractor}=adapter([{note_list:[{id,title:'小红书笔记',desc,type:'normal',
      images_list:[{url:'https://sns-img.xhscdn.com/z.jpg'},{url:'https://sns-img.xhscdn.com/a.jpg'}]}]}]);
    const result=await extractor.extract('https://www.xiaohongshu.com/explore/'+id,signal());
    expect(result.contentType).toBe('article');
    expect(result.markdown).toContain('![](<https://sns-img.xhscdn.com/z.jpg>)');
    expect(result.markdown.indexOf('/z.jpg')).toBeLessThan(result.markdown.indexOf('/a.jpg'));
  });

  it.each(['https://www.douyin.com/video/123','https://www.bilibili.com.example.org/video/BV123'])(
    'stops on an unexpected redirect target %s', async location=>{
      const fetchImpl=vi.fn<typeof fetch>().mockResolvedValueOnce(new Response(null,{status:301,headers:{location}}));
      const extractor=new LinkExtractor(new JustOneApiAdapter(new ProviderClient('justone','fixture',fetchImpl)));
      await expect(extractor.extract('https://b23.tv/example',signal())).rejects.toMatchObject({code:'LINK_ACCESS_UNKNOWN'});
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

  it('does not start a provider lookup after task cancellation',async()=>{
    const controller=new AbortController();
    const fetchImpl=vi.fn<typeof fetch>(async()=>{controller.abort();throw controller.signal.reason;});
    const extractor=new LinkExtractor(new JustOneApiAdapter(new ProviderClient('justone','fixture',fetchImpl)));
    await expect(extractor.extract('https://b23.tv/example',controller.signal)).rejects.toMatchObject({name:'AbortError'});
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
  it('classifies restrictions before transcription',async()=>{
    const paid=adapter({videoData:{rights:{pay:1}}});
    await expect(paid.extractor.extract('https://www.bilibili.com/video/BV123',signal())).rejects.toMatchObject({userMessage:'付费内容不可导入'});
    const denied=adapter({aweme_detail:{status:{is_private:true}}});
    await expect(denied.extractor.extract('https://www.douyin.com/video/123',signal())).rejects.toMatchObject({code:'LINK_PRIVATE'});
    const video=adapter({aweme_detail:{aweme_type:0,aweme_id:'123',video:{play_addr:{url_list:['https://media.example/a.mp4']}}}});
    await expect(video.extractor.extract('https://www.douyin.com/video/123',signal())).rejects.toMatchObject({userMessage:'暂不可转写'});
  });
  it('keeps all Bilibili parts in source order when rendering transcripts',async()=>{
    const mock=vi.fn(async()=>Response.json({code:0,data:{videoData:{title:'演讲',state:0,bvid:'BV123',rights:{pay:0},videos:2,pages:[
      {page:2,cid:22,part:'第二段',weblink:'https://media.example/2.mp4'},{page:1,cid:11,part:'第一段',weblink:'https://media.example/1.mp4'},
    ]}}}));
    const extractor=new LinkExtractor(new JustOneApiAdapter(new ProviderClient('justone','test',mock)));
    const resolved=await extractor.resolve('https://www.bilibili.com/video/BV123?p=2',signal());
    expect(resolved.nodes).toMatchObject([{kind:'media',id:'11'},{kind:'media',id:'22'}]);
    expect(renderLink(resolved,new Map([[0,'音频一'],[1,'音频二']])).markdown).toBe('## 第一段\n\n音频一\n\n## 第二段\n\n音频二');
  });
  it('rejects an incomplete set of Bilibili part URLs before starting any transcription',async()=>{
    const {extractor}=adapter({bvid:'BV123', cid:11, p:1, videoData:{title:'视频',state:0,bvid:'BV123',cid:11,rights:{pay:0},videos:2,pages:[
      {page:1,cid:11},{page:2,cid:22,weblink:'https://www.bilibili.com/video/BV123?p=2'},
    ]},dash_info:{dash:{audio:[{base_url:'https://cdn.example/first.m4s',codecs:'mp4a.40.2',mimeType:'audio/mp4'}]}}});
    await expect(extractor.resolve('https://www.bilibili.com/video/BV123',signal())).rejects.toMatchObject({code:'LINK_PART_MEDIA_UNAVAILABLE'});
  });

  it('groups DASH audio aliases and CDN mirrors by rendition and binds them only to their current CID',async()=>{
    const url='https://cdn.example/lecture.m4s',mirror='https://backup.example/lecture.m4s';
    const first='https://cdn.example/other.mp4',large='https://cdn.example/large.m4s';
    const {extractor}=adapter({bvid:'BV123',cid:'22',p:2,videoData:{bvid:'BV123',cid:22,title:'演示',state:0,rights:{pay:0,download:1},
      videos:2,pages:[{page:1,cid:11,weblink:first},{page:2,cid:22}]},dash_info:{dash:{
        video:[{baseUrl:'https://cdn.example/silent.m4s'}],audio:[
          {baseUrl:'https://cdn.example/opus.webm',mimeType:'audio/webm',codecs:'opus'},
          {baseUrl:large,mimeType:'audio/mp4',codecs:'mp4a.40.2',bandwidth:192000},
          {baseUrl:url,base_url:url,backupUrl:[mirror],backup_url:[mirror],mime_type:'audio/mp4',codecs:'mp4a.40.2',bandwidth:96000},
        ]}}});
    const {nodes}=await extractor.resolve('https://www.bilibili.com/video/BV123',signal());
    expect(nodes).toMatchObject([{id:'11',url:first,sources:[{urls:[first]}]},
      {id:'22',url,sources:[{urls:[url,mirror]},{urls:[large]}]}]);
  });

  it.each([0, false])('accepts public Bilibili audio when rights.download is %s', async download => {
    const url = 'https://cdn.example/lecture.m4s';
    const videoData = {
      title:'演示', state:0, bvid:'BV123', cid:11, videos:1, rights:{pay:0,download}, pages:[{page:1,cid:11}],
    };
    const {extractor} = adapter({videoData,dash_info:{dash:{audio:[{baseUrl:url,codecs:'mp4a.40.2'}]}}});
    await expect(extractor.resolve('https://www.bilibili.com/video/BV123',signal()))
      .resolves.toMatchObject({nodes:[{id:'11',url}]});
  });

  it('rejects conflicting DASH ownership, preview streams, private videos and partial segments',async()=>{
    const url='https://cdn.example/part.m4s', page={page:1,cid:11};
    const video={title:'演示',state:0,bvid:'BV123',cid:11,videos:1,rights:{pay:0},pages:[page]};
    const dash={audio:[{baseUrl:url,mimeType:'audio/mp4',codecs:'mp4a.40.2'}]};
    for (const [data,code] of [
      [{bvid:'BV456',videoData:video,cid:11,dash_info:{dash}},'LINK_ACCESS_UNKNOWN'],
      [{cid:22,videoData:video,dash_info:{dash}},'LINK_MEDIA_URL_UNAVAILABLE'],
      [{p:2,videoData:video,dash_info:{dash}},'LINK_MEDIA_URL_UNAVAILABLE'],
      [{videoData:video,dash_info:{dash,is_preview_play:1}},'LINK_ACCESS_UNKNOWN'],
      [{videoData:{...video,is_private:true,rights:{pay:0,download:0}},dash_info:{dash}},'LINK_PRIVATE'],
      [{videoData:{...video,rights:{pay:0,download:false}},dash_info:{}},'LINK_MEDIA_URL_UNAVAILABLE'],
      [{videoData:video,dash_info:{durl:[{url},{url}]}},'LINK_MEDIA_URL_UNAVAILABLE'],
    ] as const) {
      await expect(adapter(data).extractor.resolve('https://www.bilibili.com/video/BV123',signal())).rejects.toMatchObject({code});
    }
    await expect(adapter({videoData:video,dash_info:{durl:[{url}]}}).extractor.resolve('https://www.bilibili.com/video/BV123',signal()))
      .resolves.toMatchObject({nodes:[{id:'11',url}]});
  });

  it('selects signed JPEGs for Douyin gallery images in post order', async () => {
    const origin = 'https://img.example/cover_vvic~origin.image?hint=.jpg';
    const first = 'https://img.example/first:q80.jpeg?x-expires=123&x-signature=a%2Bb%2Fc%3D';
    const second = 'https://img.example/second.JPG?sig=c%2Bd';
    const {extractor, fetchImpl} = adapter({aweme_detail: {
      aweme_type:68, aweme_id:'123', desc:'图集',
      images:[
        {url_list:[origin, 'https://img.example/first.webp', first, 'https://img.example/alternate.jpg']},
        {url_list:['http://img.example/second.jpg', 'https://user@img.example/second.jpg', second]},
      ],
    }});
    const result = await extractor.extract('https://www.douyin.com/note/123', signal());
    expect(result).toMatchObject({contentType:'article', markdown:`图集\n\n![](<${first}>)\n\n![](<${second}>)`});
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('uses other display formats and retains opaque HTTPS gallery URLs', async () => {
    const png = 'https://img.example/preview.png';
    const opaque = 'https://img.example/original?sig=abc';
    const {extractor} = adapter({aweme_detail:{
      aweme_type:68, aweme_id:'123', desc:'图集',
      images:[{url_list:['https://img.example/photo_vvic~origin.image', png]}, {url_list:[opaque]}],
    }});
    const result = await extractor.extract('https://www.douyin.com/note/123', signal());
    expect(result.markdown).toBe(`图集\n\n![](<${png}>)\n\n![](<${opaque}>)`);
  });

  it('rejects an incomplete Douyin gallery when a photo has no usable display URL', async () => {
    const {extractor} = adapter({aweme_detail:{
      aweme_type:68, aweme_id:'123', desc:'图集',
      images:[
        {url_list:['https://img.example/valid.jpg']},
        {url_list:['https://img.example/photo_vvic~origin.image', 'invalid', 'http://img.example/photo.jpg']},
      ],
    }});
    await expect(extractor.extract('https://www.douyin.com/note/123', signal()))
      .rejects.toMatchObject({code:'LINK_ACCESS_UNKNOWN'});
  });

  it.each([61, 68, undefined])('uses playable video regardless of Douyin type %s', async aweme_type => {
    const url = 'https://cdn.example/play.mp4';
    const {extractor} = adapter({aweme_detail:{
      aweme_id:'123', aweme_type, images:[], video:{play_addr_h264:{url_list:[url]}},
    }});
    await expect(extractor.resolve('https://www.douyin.com/video/123',signal()))
      .resolves.toMatchObject({nodes:[{kind:'media',format:'video',url}]});
  });

  it.each([
    [{is_paid:true},'LINK_PAID_CONTENT'], [{is_private:true},'LINK_PRIVATE'],
    [{is_delete:1},'LINK_DELETED'], [{is_prohibited:true},'LINK_PRIVATE'],
    [{is_preview:1},'LINK_ACCESS_UNKNOWN'], [{is_partial:true},'LINK_ACCESS_UNKNOWN'],
  ] as const)('checks Douyin restrictions before selecting content (%j)', async (status,code) => {
    const {extractor} = adapter({aweme_detail:{
      aweme_id:'123', aweme_type:61, status, images:[{url_list:['https://img.example/x.jpg']}],
      video:{play_addr:{url_list:['https://cdn.example/play.mp4']}},
    }});
    await expect(extractor.resolve('https://www.douyin.com/video/123',signal())).rejects.toMatchObject({code});
  });

  it('takes a valid Douyin playback variant, without substituting its soundtrack or poster', async()=>{
    const url='https://cdn.example/123.mp4?expire=fixture';
    const {extractor}=adapter({aweme_detail:{aweme_type:0,aweme_id:'123',desc:'片段',video:{
      play_addr:{url_list:['file:///private/local']},play_addr_h264:{url_list:['',url]},
    }}});
    expect(await extractor.resolve('https://www.douyin.com/video/123',signal())).toMatchObject({
      platform:'douyin',nodes:[{kind:'media',format:'video',id:'123',url}],
    });
    const missing=adapter({aweme_detail:{aweme_type:0,aweme_id:'123',music:{play_url:{url_list:[url]}}}});
    await expect(missing.extractor.resolve('https://www.douyin.com/video/123',signal())).rejects.toMatchObject({code:'LINK_MEDIA_URL_UNAVAILABLE'});
  });

  it.each([false, 0])('uses public Douyin playback when allow_download is %s', async allowDownload => {
    const url = 'https://cdn.example/play.mp4';
    const detail = {
      aweme_type:0, aweme_id:'123', video_control:{allow_download:allowDownload},
      video:{play_addr:{url_list:[url]},download_addr:{url_list:['https://cdn.example/download.mp4']}},
    };
    const resolve = (item: unknown) =>
      adapter({aweme_detail:item}).extractor.resolve('https://www.douyin.com/video/123',signal());
    await expect(resolve(detail)).resolves.toMatchObject({nodes:[{url,sources:[{urls:[url]}]}]});
    await expect(resolve({...detail,status:{is_private:true}})).rejects.toMatchObject({code:'LINK_PRIVATE'});
    await expect(resolve({...detail,video:{...detail.video,play_addr:{url_list:[]}}}))
      .rejects.toMatchObject({code:'LINK_MEDIA_URL_UNAVAILABLE'});
  });

  it('prefers the H.264 and download renditions, merging genuine duplicate files without conflating the shared work URI',async()=>{
    const cdn='https://cdn.example/', first=cdn+'h264', mirror=cdn+'h264-b', third=cdn+'h264-c', download=cdn+'save', play=cdn+'play', small=cdn+'small';
    const {extractor,fetchImpl}=adapter({aweme_detail:{aweme_type:0,aweme_id:'123',desc:'视频',video_control:{allow_download:true},video:{
      play_addr_h264:{uri:'shared',file_hash:'h264-hash',url_list:[first,mirror,first]},
      download_addr:{uri:'shared',url_list:[download]},
      play_addr:{uri:'shared',file_hash:'main-hash',data_size:500,url_list:[play]},
      play_addr_265:{uri:'shared',url_list:[play]},
      bit_rate:[{play_addr:{file_hash:'h264-hash',url_list:[third]}},{play_addr:{uri:'shared',data_size:250,url_list:[small]}}],
    }}});
    const result=await extractor.resolve('https://www.douyin.com/video/123',signal());
    expect(result.nodes).toMatchObject([{id:'123',url:first,sources:[{urls:[first,mirror,third]},{urls:[download]},{urls:[small]},{urls:[play]}]}]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('tries one smaller declared MP4 before the H.264 and download renditions', async()=>{
    const address = (name:string, bytes:number) => ({url_list:[`https://cdn.example/${name}`],data_size:bytes});
    const small=address('small',200), medium=address('medium',500), h264=address('h264',700), download=address('download',900);
    const {extractor}=adapter({aweme_detail:{aweme_type:0,aweme_id:'123',video:{
      play_addr_h264:h264,download_addr:download,bit_rate:[
        {format:'mp4',play_addr:medium},{format:'mp4',play_addr:small},{format:'other',play_addr:address('other',100)},
      ],
    }}});
    const {nodes}=await extractor.resolve('https://www.douyin.com/video/123',signal());
    expect(nodes[0]).toMatchObject({url:small.url_list[0]});
    if (nodes[0]?.kind!=='media') throw new Error('expected media');
    expect(nodes[0].sources?.slice(0,3)).toEqual([small,h264,download].map(a=>({urls:a.url_list})));
  });

  it('requests XHS video detail V6 only when the exact video note lacks a usable V1 URL', async()=>{
    const id='1234567890abcdef12345678',url='https://media.example/a.mp4?signature=short';
    const {extractor,fetchImpl}=adapter([{note_list:[{id,title:'笔记',type:'video',video:{url:''}}]}],[
      {id:'other',type:'video',video_info_v2:{}},
      {id,type:'video',video_info_v2:{media:{stream:{h264:[
        {master_url:'https://media.example/silent.mp4',audio_duration:0},
        {master_url:'file:///private/file.mp4',backup_urls:[url],format:'mp4',audio_codec:'aac'},
      ]}}}},
    ]);
    expect(await extractor.resolve('https://www.xiaohongshu.com/explore/'+id,signal())).toMatchObject({
      nodes:[{kind:'media',id,url}],
    });
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    const request=new URL((fetchImpl.mock.calls[1] as unknown as [URL])[0]);
    expect(request.pathname).toBe('/api/xiaohongshu/get-note-detail/v6');
    expect(request.searchParams.get('noteId')).toBe(id);
  });

  it('renders a video-only article in source order, using IDs stable across rotating CDN credentials',async()=>{
    const article=(sign:string)=>({title:'视频',html:'<video data-mpvid="a"><source src="https://cdn.example/a.mp4"></video>'
      +'<video src="https://cdn.example/b.mp4?sign='+sign+'"></video>'});
    const {extractor}=adapter(article('first'),article('second'));
    const resolved=await extractor.resolve(articleUrl,signal());
    expect(resolved.nodes).toMatchObject([{id:'a',url:'https://cdn.example/a.mp4'},{id:expect.stringMatching(/^path:/u)}]);
    const fresh=await extractor.resolve(articleUrl,signal());
    expect(fresh.nodes[1]).toMatchObject({...resolved.nodes[1],url:'https://cdn.example/b.mp4?sign=second'});
    const transcripts=new Map([[1,'乙'],[0,'<甲>']]);
    expect(renderLink(resolved,transcripts)).toMatchObject({contentType:'video',markdown:'&lt;甲&gt;\n\n乙'});
    expect(()=>renderLink(resolved,new Map([[1,'乙']]))).toThrow('LINK_ACCESS_UNKNOWN');
  });
  it('rejects multiple WeChat parts whose only distinguishing data is an expiring URL query',async()=>{
    const {extractor}=adapter({title:'视频',html:'<video src="https://cdn.example/p?id=1"></video><video src="https://cdn.example/p?id=2"></video>'});
    await expect(extractor.resolve(articleUrl,signal())).rejects.toMatchObject({code:'LINK_ACCESS_UNKNOWN'});
  });
  it('describes an unavailable direct URL, missing speech and video processing failures distinctly',()=>{
    for (const code of ['LINK_MEDIA_URL_UNAVAILABLE','VIDEO_DOWNLOAD_TOO_LARGE','AUDIO_EXTRACTION_FAILED','FUNASR_NO_SPEECH','INSUFFICIENT_CREDITS']) {
      expect(linkFailureMessage(code)).not.toBe('链接导入失败');
    }
  });
  it('never downloads an iframe player as a video',async()=>{
    const {extractor}=adapter({title:'播放器',html:'<iframe class="video-player" src="https://mp.weixin.qq.com/player?id=123"></iframe>'});
    await expect(extractor.resolve(articleUrl,signal())).rejects.toMatchObject({code:'LINK_MEDIA_URL_UNAVAILABLE'});
  });
  it('keeps first-party and Xiaoyuzhou links off the external supplier',async()=>{
    const provider: LinkProvider={resolve:vi.fn()};
    const extractor=new LinkExtractor(provider,{huahuoHost:'share.example'});
    for(const url of ['https://www.xiaoyuzhoufm.com/sample','https://share.example/sample']){
      await expect(extractor.extract(url,signal())).rejects.toMatchObject({code:'LINK_SOURCE_UNAVAILABLE'});
    }
    expect(provider.resolve).not.toHaveBeenCalled();
  });
});

describe('WeChat imports', () => {
  const share = 'https://weixin.qq.com/sph/AbC123';
  const id = '18446744073709551610';
  it('distinguishes articles from video shares and rejects unrelated pages', () => {
    expect(identifyPlatform('https://mp.weixin.qq.com/s?__biz=abc&mid=12&idx=1&sn=x')).toBe('wechat');
    expect(identifyPlatform('https://channels.weixin.qq.com/finder-preview/pages/feed?id=123')).toBe('wechat_channels');
    for (const url of ['https://weixin.qq.com/sph/', 'https://weixin.qq.com/download',
      'https://channels.weixin.qq.com/platform', 'https://weixin.qq.com.evil.example/sph/a',
      'https://user@weixin.qq.com/sph/a']) {
      expect(() => identifyPlatform(url)).toThrow('LINK_UNSUPPORTED');
    }
  });
  it('preserves share parameters and opaque identifiers through download and transcription', async () => {
    const original = share + '?a=b%2Bc&from=share';
    const url = 'https://cdn.example/v.mp4?sig=a%2Bb';
    const {extractor,fetchImpl} = adapter({object_id:id,object_nonce_id:'0+a=',title:'片段'}, {object_id:id,download_url:url});
    const result = await extractor.resolve(original,signal());
    const requests = fetchImpl.mock.calls.map(call => new URL((call as unknown as [URL])[0]));
    expect(requests[0]?.pathname).toBe('/api/weixin-channels/get-video-basic-info/v1');
    expect(requests[0]?.searchParams.get('feedInfo')).toBe(original);
    expect(requests[1]?.pathname).toBe('/api/weixin-channels/get-video-download-url/v1');
    expect(requests[1]?.searchParams.get('objectId')).toBe(id);
    expect(requests[1]?.searchParams.get('objectNonceId')).toBe('0+a=');
    expect(result.nodes).toEqual([{kind:'media',id,format:'video',url}]);
    expect(renderLink(result,new Map([[0,'正文']]))).toEqual({
      title:'片段',platform:'wechat_channels',contentType:'video',markdown:'正文',
    });
  });
  it('stops on restricted, mismatched or unavailable videos', async () => {
    const paid = adapter({object_id:id,is_paid:1});
    await expect(paid.extractor.resolve(share,signal())).rejects.toThrow('LINK_PAID_CONTENT');
    expect(paid.fetchImpl).toHaveBeenCalledTimes(1);
    for (const [data,code] of [
      [{is_private:true},'LINK_PRIVATE'], [{object_id:'other'},'LINK_ACCESS_UNKNOWN'],
      [{download_url:null},'LINK_MEDIA_URL_UNAVAILABLE'], [{download_url:'file:///foo'},'LINK_MEDIA_URL_UNAVAILABLE'],
    ] as const) {
      await expect(adapter({object_id:id},data).extractor.resolve(share,signal())).rejects.toThrow(code);
    }
  });
});
