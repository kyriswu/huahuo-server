import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import type pg from 'pg';
import { describe, expect, it, vi } from 'vitest';
import type { WorldArticle } from '../../src/integrations/search-index/world.js';
import { createSourceReader } from '../../src/modules/external-links/source.js';
import { work } from '../world-search-fixture.js';

const scope = {userId:randomUUID(),sessionId:randomUUID(),traceId:randomUUID()};
const asset = {sourceType:'asset',sourceId:randomUUID()} as const;
const article = {sourceType:'article',sourceId:'42'} as const;
const url = 'https://www.douyin.com/video/42';

function fixture(options: {
  source?: string;
  legacy?: string;
  saved?: boolean;
  hash?: string;
  title?: string;
  heads?: WorldArticle[];
  sessionExpired?: boolean;
}) {
  const {source,legacy,saved,hash,title,heads,sessionExpired} = options;
  const query = vi.fn(async (q: string | {name:string}, params?: unknown[]) => {
    if (typeof q !== 'string' && q.name === 'link_cards_by_asset') {
      return {rows:title ? [{content_asset_id:asset.sourceId,platform:'xiaohongshu',source_title:title}] : []};
    }
    if (typeof q !== 'string') throw Error('unexpected query');
    if (q.includes('user_sessions')) return {rowCount:sessionExpired ? 0 : 1};
    if (q.includes('news_feed_candidates')) return {rows:hash ? [{id:'42',hash}] : []};
    if (q.includes('external_link_articles')) {
      expect(params?.slice(0,2)).toEqual([asset.sourceId,scope.userId]);
      return {rows:source || legacy ? [{source_id:source,legacy_link:legacy,
        news_article_id:saved ? '42' : null,input_hash:hash}] : []};
    }
    if (!['BEGIN','COMMIT','ROLLBACK'].includes(q)) throw Error('unexpected query');
    return {rows:[]};
  });
  const tx = Object.assign(new EventEmitter(),{query,release:vi.fn()});
  const pool = {connect:async () => tx} as unknown as pg.Pool;
  const readArticles = vi.fn(async () => heads ?? []);
  const read = createSourceReader(pool,{readArticles,readBlocks:vi.fn(),readChunks:vi.fn()});
  return {read,query,readArticles};
}

describe('trusted external link sources', () => {
  it('uses the current feed or domain match and verifies the public directory identity', async () => {
    const {head} = await work(42,'公开标题','正文');
    head.source_url = url;
    const topicId = randomUUID();
    const {read,query} = fixture({heads:[head],hash:head.input_hash});
    expect(await read(scope,{...article,topicId})).toEqual({
      platform:'douyin',itemId:'42',sourceUrl:url,title:'公开标题',scope:'public',
    });
    expect(query).toHaveBeenCalledWith(expect.stringContaining('leaf.parent_id=$1'),[topicId,['42'],scope.userId]);
    const hidden = fixture({heads:[head]});
    expect(await hidden.read(scope,article)).toBeUndefined();
    expect(hidden.readArticles).not.toHaveBeenCalled();
    for (const changed of [{platform_item_id:'43'}, {access_mode:'private'}, {material_state:'pending'}, {input_hash:'x'}]) {
      const changedReader = fixture({heads:[{...head,...changed}],hash:head.input_hash});
      expect(await changedReader.read(scope,article)).toBeUndefined();
    }
  });

  it('allows saved articles past the feed window but never falls back on withdrawal or mismatch',async () => {
    const {head} = await work(42,'原题','正文');
    head.source_url = url;
    const saved = {source:url,saved:true,heads:[head],hash:head.input_hash};
    const {read,query} = fixture(saved);
    expect(await read(scope,asset)).toMatchObject({scope:'public',itemId:'42',title:'原题'});
    expect(query).not.toHaveBeenCalledWith(expect.stringContaining('news_feed_candidates'),expect.anything());
    const withdrawn = {...head,id:head.id+1,record_kind:'withdrawn' as const};
    for (const change of [{hash:undefined},{hash:'changed'}, {heads:[head,withdrawn]}, {source:url+'1'}]) {
      expect(await fixture({...saved,...change}).read(scope,asset)).toBeUndefined();
    }
  });

  it('rejects a withdrawal racing the directory read',async () => {
    const {head} = await work(42,'原题','正文');
    head.source_url = url;
    for (const ref of [article,asset]) {
      const {read,readArticles,query} = fixture({source:url,saved:true,hash:head.input_hash});
      readArticles.mockImplementationOnce(async () => {
        query.mockImplementation(async sql => typeof sql === 'string' && sql.includes('user_sessions')
          ? {rowCount:1} : {rows:[]});
        return [head];
      });
      expect(await read(scope,ref)).toBeUndefined();
    }
  });

  it('rejects untrusted references, invalid sessions and unsupported destinations', async () => {
    const {read,query} = fixture({});
    expect(await read(scope,{...article,sourceId:url})).toBeUndefined();
    expect(await read(scope,{...asset,topicId:randomUUID()})).toBeUndefined();
    expect(query).not.toHaveBeenCalled();
    expect(await read(scope,asset)).toBeUndefined();
    await expect(fixture({source:url,sessionExpired:true}).read(scope,asset)).rejects.toMatchObject({statusCode:401});
    for (const source of ['https://example.org','https://www.douyin.com/login','https://u@mp.weixin.qq.com/s/a',
      'https://www.bilibili.com/video/BV1?p=2&p=3']) {
      expect(await fixture({source}).read(scope,asset)).toBeUndefined();
    }
  });

  it('binds only the original imported title and never treats share codes as item IDs',async () => {
    const source = 'https://xhslink.com/o/abc123';
    const target = {platform:'xiaohongshu',scope:'asset:'+asset.sourceId,sourceUrl:source};
    expect(await fixture({source,title:'原始标题'}).read(scope,asset)).toEqual({...target,title:'原始标题',trustedTitle:true});
    expect(await fixture({source,title:'小红书笔记'}).read(scope,asset)).toEqual(target);
    const a = await fixture({legacy:source}).read(scope,asset);
    const b = await fixture({legacy:source+'2'}).read(scope,asset);
    expect(a?.sourceUrl).toBe(source);
    expect(a?.scope).not.toBe(b?.scope);
    expect(a?.title).toBeUndefined();
  });

  it('preserves part numbers and full WeChat parameters without exposing a private title', async () => {
    const long = 'https://mp.weixin.qq.com/s?__biz=ABC%3D%3D&mid=999&idx=2&sn=xyz';
    for (const [source,platform,identity] of [
      ['https://www.bilibili.com/video/BV123?p=2','bilibili',{itemId:'BV123',partId:'2'}],
      ['http://www.bilibili.com/video/av123','bilibili',{itemId:'123'}],
      ['https://www.douyin.com/slides/100','douyin',{itemId:'100'}],
      [long,'wechat',{itemId:'ABC==_999_2'}],
      ['https://mp.weixin.qq.com/s/a','wechat',{}],
      ['https://weixin.qq.com/sph/share','wechat_channels',{}],
    ] as const) {
      expect(await fixture({source}).read(scope,asset)).toEqual({
        platform,scope:'asset:'+asset.sourceId,sourceUrl:source.replace(/^http:/,'https:'),...identity,
      });
    }
  });
});
