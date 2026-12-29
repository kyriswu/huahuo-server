import { describe, expect, it, vi } from 'vitest';
import { canLookup, localCandidate } from '../../src/modules/external-links/candidate.js';
import { createLinkProvider } from '../../src/modules/external-links/provider.js';
import type { LinkTarget } from '../../src/modules/external-links/types.js';

const noteId = 'a'.repeat(24), aweme = '7721651154601446694';
const article: LinkTarget = {platform:'xiaohongshu',itemId:noteId,scope:'public',title:'公开的完整原标题',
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
    const target: LinkTarget = {platform:'bilibili',scope:'asset:1',sourceUrl:'https://b23.tv/abC1234'};
    expect(localCandidate(target)).toBe(target.sourceUrl);
    expect(localCandidate({...target,itemId:'12345'})).toBe('https://www.bilibili.com/video/av12345');
    expect(localCandidate({...target,itemId:'BV1dujdzrEA4',partId:'2'}))
      .toBe('https://www.bilibili.com/video/BV1dujdzrEA4?p=2');
    expect(localCandidate({...target,itemId:'12345',partId:'0'})).toBeUndefined();
    expect(canLookup({...target,itemId:'12345'})).toBe(false);
  });

  it('does not exchange or drop WeChat share parameters',() => {
    for (const target of [
      {platform:'wechat',scope:'asset:1',sourceUrl:'https://mp.weixin.qq.com/s?__biz=MzA4NjczMzE1Mw%3D%3D&mid=2649165016&idx=1&sn=3734492e4a22f2f1aec9639ad2db643c'},
      {platform:'wechat_channels',scope:'asset:2',sourceUrl:'https://weixin.qq.com/sph/AXwsQHdvu9'},
    ] as const) {
      expect(localCandidate(target)).toBe(target.sourceUrl);
      expect(canLookup(target)).toBe(false);
    }
  });
});

describe('external link provider',() => {
  it('uses one page of JustOne search and binds a token to the exact note, not a similar title',async() => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(Response.json({code:0,data:{items:[
      {model_type:'note',note:{id:'b'.repeat(24),title:article.title,xsec_token:'wrong'}},
      {model_type:'note',note:{id:noteId,type:'normal',xsec_token:'new+token='}},
    ]}}));
    const lookup = createLinkProvider(justOne,fetchImpl);
    const candidate = new URL((await lookup({...article,sourceUrl:article.sourceUrl+'?xsec_token=old'},signal))!);
    expect(candidate.pathname).toBe('/discovery/item/'+noteId);
    expect(candidate.searchParams.get('xsec_token')).toBe('new+token=');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url,init] = fetchImpl.mock.calls[0]!;
    const request = new URL(String(url));
    expect(request.pathname).toBe('/api/xiaohongshu/search-note/v2');
    expect(Object.fromEntries(request.searchParams)).toEqual({token:'test',keyword:article.title,page:'1'});
    expect(init?.redirect).toBe('error');
  });

  it('rejects sponsored cards, mismatched IDs, missing tokens and unsuccessful search envelopes',async() => {
    const note = {id:noteId,type:'normal',xsec_token:'signed'};
    const fetchImpl = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json({code:0,data:{items:[
        {model_type:'ads',ads:{note}}, {model_type:'ads',note},
        {model_type:'note',note:{...note,note_id:'b'.repeat(24)}},
        {model_type:'note',note:{id:noteId,type:'normal'}},
      ]}}))
      .mockResolvedValueOnce(Response.json({code:0,data:{result:{success:false},items:[{model_type:'note',note}]}}))
      .mockResolvedValueOnce(Response.json({code:302,data:{items:[{model_type:'note',note}]}}));
    const lookup = createLinkProvider(justOne,fetchImpl);
    for (let i=0;i<3;i++) expect(await lookup(article,signal)).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('uses the current provider snapshot, rejects restricted works and never silently switches',async() => {
    const settings: Parameters<typeof createLinkProvider>[0] = {
      externalLinkProviders:{xiaohongshu:'tikhub'},tikHubApiToken:'test',justOneApiToken:'other',
    };
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json({
      code:200,data:{data:{items:[{id:noteId,note_card:{note_id:noteId},xsec_token:'abc'}]}},
    })).mockResolvedValueOnce(Response.json({code:200,data:{items:[{note:{id:noteId,is_private:true,xsec_token:'abc'}}]}}));
    const record=vi.fn();
    const lookup = createLinkProvider(settings,fetchImpl,record);
    expect(await lookup(article,signal)).toContain('xsec_token=abc');
    expect(new URL(String(fetchImpl.mock.calls[0]![0])).hostname).toBe('api.tikhub.io');
    expect(new Headers(fetchImpl.mock.calls[0]![1]?.headers).get('authorization')).toBe('Bearer test');
    expect(await lookup(article,signal)).toBeUndefined();
    settings.externalLinkProviders = {xiaohongshu:'dataxapi'};
    expect(await lookup(article,signal)).toBeUndefined();
    settings.externalLinkProviders = undefined;
    expect(await lookup(article,signal)).toBeUndefined();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(record.mock.calls).toEqual([['xiaohongshu','tikhub','success',expect.any(Number)],['xiaohongshu','tikhub','failed',expect.any(Number)]]);
  });

  it('never uses import settings to choose an access provider, even when its credentials are present',async()=>{
    const config={justOneApiToken:'mock',tikHubApiToken:'mock',linkProviders:{xiaohongshu:'justone',douyin:'tikhub'}};
    const request=vi.fn<typeof fetch>(),record=vi.fn();
    const lookup=createLinkProvider(config,request,record);
    for(const target of [article,douyin]) expect(await lookup(target,signal)).toBeUndefined();
    expect(request).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });

  it('only accepts the original title verified by the source reader, not editable asset metadata',async() => {
    const fetchImpl = vi.fn<typeof fetch>();
    const lookup = createLinkProvider(justOne,fetchImpl);
    for (const invalid of [{scope:'asset:1'},{title:'  '},{itemId:undefined},{itemId:'bad'}]) {
      expect(await lookup({...article,...invalid},signal)).toBeUndefined();
    }
    expect(await createLinkProvider({externalLinkProviders:justOne.externalLinkProviders},fetchImpl)(article,signal)).toBeUndefined();
    await expect(lookup(article,AbortSignal.abort())).rejects.toMatchObject({name:'AbortError'});
    expect(fetchImpl).not.toHaveBeenCalled();
    const saved = {...article,scope:'asset:1',trustedTitle:true};
    expect(canLookup(saved)).toBe(true);
    expect(canLookup({...saved,itemId:undefined})).toBe(false);
    expect(canLookup({...saved,title:undefined})).toBe(false);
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
