import { describe, expect, it, vi } from 'vitest';
import { canLookup, localCandidate } from '../../src/modules/external-links/candidate.js';
import { createLinkProvider } from '../../src/modules/external-links/provider.js';
import type { LinkTarget } from '../../src/modules/external-links/types.js';

const noteId = 'a'.repeat(24), aweme = '7721651154601446694';
const article: LinkTarget = {platform:'xiaohongshu',itemId:noteId,scope:'public',
  sourceUrl:'https://www.xiaohongshu.com/explore/'+noteId};
const douyin: LinkTarget = {platform:'douyin',itemId:aweme,scope:'public',sourceUrl:'https://www.douyin.com/video/'+aweme};
const signal = new AbortController().signal;
const justOne = {justOneApiToken:'test',externalLinkProviders:{xiaohongshu:'justone',douyin:'justone'}} as const;

describe('local external links',() => {
  it('distinguishes a bare note URL from a signed page or short share',() => {
    expect(localCandidate(article)).toBeUndefined();
    for (const sourceUrl of [article.sourceUrl+'?xsec_token=signed%2Bvalue&other=2','https://xhslink.com/o/2Ar7li7kETh']) {
      expect(localCandidate({...article,sourceUrl})).toBe(sourceUrl);
    }
    expect(localCandidate({...article,sourceUrl:'https://example.org/?xsec_token=signed'})).toBeUndefined();
  });

  it('builds the mobile video or image page using the exact work identifier',() => {
    expect(localCandidate(douyin)).toBe('https://www.iesdouyin.com/share/video/'+aweme+'/');
    for (const kind of ['note','slides']) {
      const sourceUrl = 'https://www.douyin.com/'+kind+'/'+aweme;
      expect(localCandidate({...douyin,sourceUrl})).toBe('https://www.iesdouyin.com/share/note/'+aweme+'/');
    }
    expect(localCandidate({...douyin,itemId:'123'})).toBeUndefined();
  });

  it('preserves the requested part and replaces a lost Bilibili short mapping locally',() => {
    const target: LinkTarget = {platform:'bilibili',scope:'url:1',sourceUrl:'https://b23.tv/abC1234'};
    expect(localCandidate(target)).toBe(target.sourceUrl);
    expect(localCandidate({...target,itemId:'12345'})).toBe('https://m.bilibili.com/video/av12345');
    expect(localCandidate({...target,itemId:'BV1dujdzrEA4',partId:'2'}))
      .toBe('https://m.bilibili.com/video/BV1dujdzrEA4?p=2');
    expect(localCandidate({...target,itemId:'12345',partId:'0'})).toBeUndefined();
    expect(canLookup({...target,itemId:'12345'})).toBe(false);
  });

  it('does not exchange or drop WeChat share parameters',() => {
    for (const target of [
      {platform:'wechat',scope:'url:1',sourceUrl:'https://mp.weixin.qq.com/s?__biz=MzA4NjczMzE1Mw%3D%3D&mid=2649165016&idx=1&sn=3734492e4a22f2f1aec9639ad2db643c'},
      {platform:'wechat_channels',scope:'url:2',sourceUrl:'https://weixin.qq.com/sph/AXwsQHdvu9'},
    ] as const) {
      expect(localCandidate(target)).toBe(target.sourceUrl);
      expect(canLookup(target)).toBe(false);
    }
  });
});

describe('external link provider',() => {
  const title='公开的完整原标题';
  const detail=(note:unknown={id:noteId,title})=>Response.json({code:0,data:[{note_list:[note]}]});

  it('fetches the title by ID and matches the exact note on one page without sending the source URL',async()=>{
    const http=vi.fn<typeof fetch>().mockResolvedValueOnce(detail())
      .mockResolvedValueOnce(Response.json({code:0,data:{items:[
        {model_type:'note',note:{id:'b'.repeat(24),title,xsec_token:'wrong'}},
        {model_type:'note',note:{id:noteId,type:'normal',xsec_token:'new+token='}},
      ]}}));
    const lookup=createLinkProvider(justOne,http);
    const result=new URL((await lookup(article,signal))!);
    expect(result.pathname).toBe('/discovery/item/'+noteId);
    expect(result.searchParams.get('xsec_token')).toBe('new+token=');
    const requests=http.mock.calls.map(([url])=>new URL(String(url)));
    expect(requests.map(u=>u.pathname)).toEqual(['/api/xiaohongshu/get-note-detail/v1','/api/xiaohongshu/search-note/v2']);
    expect(requests.map(u=>Object.fromEntries(u.searchParams))).toEqual([{noteId,token:'test'},{token:'test',keyword:title,page:'1'}]);
    expect(http.mock.calls.every(([,init])=>init?.redirect==='error')).toBe(true);
  });

  it('matches historical notes with a wrapper-only ID but skips ambiguous or conflicting cards',async()=>{
    const http=vi.fn<typeof fetch>().mockResolvedValueOnce(detail({id:noteId,note_card:{type:'normal',title}}))
      .mockResolvedValueOnce(Response.json({code:0,data:{items:[
        {id:noteId,xsec_token:'no-card'},
        {id:noteId,note_card:{type:'normal',note_id:'b'.repeat(24)},xsec_token:'wrong'},
        {id:noteId,note_card:{type:'normal'},xsec_token:'wrapper-token'},
      ]}}));
    expect(await createLinkProvider(justOne,http)(article,signal)).toContain('xsec_token=wrapper-token');
    expect(http).toHaveBeenCalledTimes(2);
  });

  it('uses a matching public note token from the detail response without a second request',async()=>{
    const http=vi.fn<typeof fetch>().mockResolvedValueOnce(detail({id:noteId,xsec_token:'signed+value='}));
    const url=await createLinkProvider(justOne,http)(article,signal);
    expect(new URL(url!).searchParams.get('xsec_token')).toBe('signed+value=');
    expect(http).toHaveBeenCalledTimes(1);
  });

  it('stops before search on missing titles, incompatible identity, private notes or unavailable credentials',async()=>{
    const http=vi.fn<typeof fetch>();
    const lookup=createLinkProvider(justOne,http);
    for(const note of [{id:noteId,title:' '},{id:'b'.repeat(24),title},{id:noteId,note_id:'b'.repeat(24),title},
      {id:noteId,is_private:true,title,xsec_token:'invalid'}]) {
      http.mockResolvedValueOnce(detail(note));
      expect(await lookup(article,signal)).toBeUndefined();
    }
    for(const itemId of [undefined,'bad']) expect(await lookup({...article,itemId},signal)).toBeUndefined();
    await expect(lookup(article,AbortSignal.abort())).rejects.toMatchObject({name:'AbortError'});
    expect(await createLinkProvider({externalLinkProviders:justOne.externalLinkProviders},http)(article,signal)).toBeUndefined();
    expect(http).toHaveBeenCalledTimes(4);
    expect(canLookup(article)).toBe(true);
  });

  it('rejects sponsored cards, mismatched IDs, missing tokens and failed search envelopes',async()=>{
    const note={id:noteId,type:'normal',xsec_token:'signed'};
    const http=vi.fn<typeof fetch>();
    const lookup=createLinkProvider(justOne,http);
    for(const payload of [
      {code:0,data:{items:[{model_type:'ads',note},{model_type:'note',note:{...note,note_id:'b'.repeat(24)}},
        {model_type:'note',note:{id:noteId,type:'normal'}}]}},
      {code:0,data:{result:{success:false},items:[{model_type:'note',note}]}},
      {code:302,data:{items:[{model_type:'note',note}]}},
    ]) {
      http.mockResolvedValueOnce(detail()).mockResolvedValueOnce(Response.json(payload));
      expect(await lookup(article,signal)).toBeUndefined();
    }
    expect(http).toHaveBeenCalledTimes(6);
  });

  it('uses only the selected TikHub snapshot and measures the two endpoints separately',async()=>{
    const settings:Parameters<typeof createLinkProvider>[0]={
      externalLinkProviders:{xiaohongshu:'tikhub'},tikHubApiToken:'test',justOneApiToken:'other',
    };
    const http=vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({code:200,data:{data:{note_list:[{note_id:noteId,title}]}}}))
      .mockResolvedValueOnce(Response.json({code:200,data:{data:{items:[{id:noteId,note_card:{note_id:noteId},xsec_token:'abc'}]}}}))
      .mockResolvedValueOnce(new Response(null,{status:503}));
    const record=vi.fn();
    const lookup=createLinkProvider(settings,http,record);
    expect(await lookup(article,signal)).toContain('xsec_token=abc');
    expect(new URL(String(http.mock.calls[0]![0])).searchParams.get('note_id')).toBe(noteId);
    expect(new Headers(http.mock.calls[0]![1]?.headers).get('authorization')).toBe('Bearer test');
    expect(await lookup(article,signal)).toBeUndefined();
    settings.externalLinkProviders={xiaohongshu:'dataxapi'};
    expect(await lookup(article,signal)).toBeUndefined();
    settings.externalLinkProviders=undefined;
    expect(await lookup(article,signal)).toBeUndefined();
    expect(http).toHaveBeenCalledTimes(3);
    expect(http.mock.calls.every(([u])=>new URL(String(u)).hostname==='api.tikhub.io')).toBe(true);
    expect(record.mock.calls.map(c=>[c[1],c[2],c[3]])).toEqual([
      ['tikhub','/api/v1/xiaohongshu/app_v2/get_note_detail','success'],
      ['tikhub','/api/v1/xiaohongshu/app_v2/search_notes','success'],
      ['tikhub','/api/v1/xiaohongshu/app_v2/get_note_detail','failed'],
    ]);
  });

  it('never uses import settings to choose an access provider, even when its credentials are present',async()=>{
    const config={justOneApiToken:'mock',tikHubApiToken:'mock',linkProviders:{xiaohongshu:'justone',douyin:'tikhub'}};
    const request=vi.fn<typeof fetch>(),record=vi.fn();
    const lookup=createLinkProvider(config,request,record);
    for(const target of [article,douyin]) expect(await lookup(target,signal)).toBeUndefined();
    expect(request).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it('selects only a same-work Douyin share page and suppresses vendor errors',async() => {
    const link = 'https://www.iesdouyin.com/share/video/'+aweme+'/?source=share';
    const response = (aweme_id:string,share_url:string) => Response.json({code:0,data:{aweme_detail:{aweme_id,share_url}}});
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response(aweme,link)).mockResolvedValueOnce(response('123',link))
      .mockResolvedValueOnce(response(aweme,'https://example.org/file.mp4'))
      .mockRejectedValueOnce(new Error('redacted'));
    const lookup = createLinkProvider(justOne,fetchImpl);
    expect(await lookup(douyin,signal)).toBe(link);
    for (let i=0;i<3;i++) expect(await lookup(douyin,signal)).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(4);
  });
});
