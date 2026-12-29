import { describe, expect, it } from 'vitest';
import { parseSourceUrl } from '../../src/modules/external-links/source.js';
import { linkKey } from '../../src/modules/external-links/repository.js';
import { localCandidate } from '../../src/modules/external-links/candidate.js';

const id='a'.repeat(24);
const bare='https://www.xiaohongshu.com/explore/'+id;
const key=(url:string)=>linkKey(parseSourceUrl(url)!);

describe('URL-only original links',()=>{
  it('identifies public work URLs and ignores fragments and tracking fields for reconstructed pages',()=>{
    expect(parseSourceUrl(bare)).toEqual({platform:'xiaohongshu',itemId:id,sourceUrl:bare,scope:'public'});
    expect(key(bare)).toBe(key(bare+'?utm_source=link#fragment'));
    expect(parseSourceUrl('http://www.douyin.com/video/42#x')).toEqual({
      platform:'douyin',sourceUrl:'https://www.douyin.com/video/42',scope:'public',itemId:'42'});
    expect(localCandidate(parseSourceUrl('https://douyin.com/note/42')!)).toBe('https://www.iesdouyin.com/share/note/42/');
    expect(parseSourceUrl('https://www.bilibili.com/video/av42?p=2')).toMatchObject({itemId:'42',partId:'2'});
    expect(key('https://m.bilibili.com/video/BV123?p=2')).not.toBe(key('https://m.bilibili.com/video/BV123'));
  });

  it('isolates signed addresses and short codes without persisting the original parameters as a scope',()=>{
    const signed=bare+'?xsec_token=abc%2B123%3D&xsec_source=pc_search';
    expect(parseSourceUrl(signed)).toMatchObject({sourceUrl:signed,itemId:id,scope:expect.stringMatching(/^url:/u)});
    expect(parseSourceUrl(signed)?.scope).not.toContain('abc%2B');
    expect(key(signed)).not.toBe(key(bare));
    expect(key(signed)).not.toBe(key(signed+'1'));
    for (const url of ['https://xhslink.com/o/abc','https://xhslink.cn/a/xyz','https://b23.tv/test','https://v.douyin.com/abc/']) {
      expect(parseSourceUrl(url)).toMatchObject({sourceUrl:url});
      expect(parseSourceUrl(url)?.itemId).toBeUndefined();
      expect(key(url)).not.toBe(key(url+'?v=1'));
    }
  });

  it('preserves WeChat signatures and does not infer identity from a Channels share code',()=>{
    const wx='https://mp.weixin.qq.com/s?__biz=ABC%3D%3D&mid=999&idx=2&sn=xyz';
    expect(parseSourceUrl(wx)).toMatchObject({platform:'wechat',sourceUrl:wx,itemId:'ABC==_999_2'});
    const channels='https://weixin.qq.com/sph/abc';
    expect(parseSourceUrl(channels)).toMatchObject({platform:'wechat_channels',sourceUrl:channels});
    expect(parseSourceUrl(channels)?.itemId).toBeUndefined();
  });

  it('denies unsupported schemes, hosts, credentials, ambiguous parts and non-work paths',()=>{
    for (const value of ['','42','javascript:alert(1)','file:///a','https://127.0.0.1/video/42',
      'https://www.douyin.com.example.org/video/42','https://user@www.douyin.com/video/42',
      bare+'?xsec_token=',bare+'?xsec_token=a&xsec_token=b','https://douyin.com:8443/video/42','https://douyin.com/login','https://douyin.com/anything',
      'https://www.bilibili.com/video/BV123?p=0','https://www.bilibili.com/video/BV123?p=2&p=3',
      'https://mp.weixin.qq.com/s?__biz=x&mid=42','https://www.xiaoyuzhoufm.com/episode/abc',
      bare+'?x=\\test',bare+'?a='+ 'x'.repeat(8192)]) expect(parseSourceUrl(value),value.slice(0,60)).toBeUndefined();
  });
});
