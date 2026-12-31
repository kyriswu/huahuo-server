import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { nextWorldRun, resumeWorldScan, worldRequestLimit } from '../../src/modules/external-world/discovery.js';
import { deferSearchVendor, selectSearchVendor, useSearchVendor } from '../../src/modules/external-world/search-failover.js';
import { searchRoute } from '../../src/modules/external-world/backoff.js';
import {
  authorizedWorldProvider, canonicalWorkUrl, loadWorldProvider, type WorldItem,
} from '../../src/modules/external-world/provider.js';

const tagId = randomUUID();
const item = {
  platform:'bilibili', platformItemId:'BV1xx411c7mD',
  sourceUrl:'https://www.bilibili.com/video/BV1xx411c7mD',
} satisfies WorldItem;
const row = {
  ...item, title:'标题', mediaKind:'video', accessMode:'public', tagIds:[tagId],
  subtitle:' 原字幕 🖐\r\n  行尾 \t', transcript:'不应使用',
};
const signal = new AbortController().signal;
const first = {platform:item.platform, tagId, keyword:'b', page:1, offset:0, limit:1};

describe('external world source controls', () => {
  it('bounds paid searches but leaves room for the full 1,000-work quota', () => {
    expect(worldRequestLimit(1)).toBe(3);
    expect(worldRequestLimit(20)).toBe(6);
    expect(worldRequestLimit(1000)).toBe(200);
    expect(worldRequestLimit(5,2)).toBe(5);
    expect(worldRequestLimit(1000,2)).toBe(200);
  });

  it('keeps the actual supplier sticky and excludes failed suppliers across page boundaries',()=>{
    const vendors=['tikhub','justone','dataxapi'];
    const cooling=new Map([['tikhub',5_000]]);
    const progress={vendor:'justone',pages_before:0,items_before:0,failed:[],deferred:[]};
    expect(searchRoute('bilibili','justone')).toBe('world-v2:bilibili:justone');
    expect(selectSearchVendor(vendors,undefined,1_000,cooling)).toEqual({vendor:'justone'});
    expect(selectSearchVendor(vendors,progress,9_000,new Map())).toEqual({vendor:'justone'});
    expect(selectSearchVendor(vendors,{...progress,failed:['justone','tikhub']},9_000,new Map()))
      .toEqual({vendor:'dataxapi'});
    expect(selectSearchVendor([],progress,9_000,cooling)).toEqual({retryAt:69_000});
  });

  it('refunds deferrals, tries unvisited candidates first and waits for the earliest eligible one',()=>{
    const vendors=['justone','tikhub','dataxapi'];
    const cooling=new Map([['dataxapi',40_000]]);
    const empty={scan_id:randomUUID(),config_rev:'r',next_page:1,pages_done:0,requests:1,attempts:0,
      items_seen:0,seen_ids:[],valid_count:0,new_count:0,invalid_items:0,duplicate_items:0,excess_items:0,stagnant_pages:0};
    const paused=deferSearchVendor(empty,'justone',1_000,5_000);
    expect(paused).toMatchObject({requests:0,attempts:0});
    expect(resumeWorldScan(paused,5)).toEqual(paused);
    expect(selectSearchVendor(vendors,paused.search,7_000,cooling)).toEqual({vendor:'tikhub'});
    const both=deferSearchVendor({...paused,requests:1},'tikhub',2_000,50_000);
    expect(selectSearchVendor(vendors,both.search,2_000,cooling)).toEqual({retryAt:6_000});
    expect(selectSearchVendor(vendors,both.search,6_000,cooling)).toEqual({vendor:'justone'});
    expect(resumeWorldScan({...paused,search:{...paused.search,deferred:[]}},5)).toBe('invalid');
  });

  it('changes just the supplier position and preserves the prior cursor on deferred substitutes',()=>{
    const open={scan_id:randomUUID(),config_rev:'r',next_page:2,pages_done:1,requests:2,attempts:0,
      items_seen:4,seen_ids:['one'],valid_count:1,new_count:1,invalid_items:1,duplicate_items:2,
      cursor:'first-only',excess_items:0,stagnant_pages:0,
      search:{vendor:'justone',pages_before:0,items_before:0,failed:[],deferred:[]}};
    const switched=useSearchVendor(open,'dataxapi');
    expect(switched).toMatchObject({next_page:1,cursor:undefined,seen_ids:['one'],valid_count:1,
      search:{vendor:'dataxapi',pages_before:1,items_before:4}});
    expect(resumeWorldScan(switched,5)).toEqual(switched);
    const deferred=deferSearchVendor(open,'dataxapi',1_000,5_000);
    expect(deferred).toMatchObject({next_page:2,cursor:'first-only',requests:1,search:{vendor:'justone'}});
    expect(resumeWorldScan({...switched,next_page:2},5)).toBe('invalid');
    expect(resumeWorldScan({...switched,search:{...switched.search,items_before:5}},5)).toBe('invalid');
  });

  it('uses the next configured Beijing minute and runs a scheduled minute once', () => {
    const now = new Date('2026-12-20T10:00:37.150Z'); // 18:00 in Beijing
    expect(nextWorldRun([1080,360], now, true).toISOString()).toBe('2026-12-20T10:00:00.000Z');
    expect(nextWorldRun([1080,360], now).toISOString()).toBe('2026-12-20T22:00:00.000Z');
    expect(nextWorldRun([0,1080], now).toISOString()).toBe('2026-12-20T16:00:00.000Z');
  });

  it('resumes older valid scans but never infers a budget from a damaged continuation', () => {
    const projection = {config_rev:'rev'};
    const open = {...projection, scan_id:randomUUID(), next_page:2, pages_done:1, requests:2, attempts:1,
      cursor:'page-2', seen_ids:['one','two'], valid_count:2, new_count:1, items_seen:4, duplicate_items:1,
      invalid_items:1, excess_items:0, stagnant_pages:0};
    expect(resumeWorldScan(projection,3)).toBe('new');
    expect(resumeWorldScan(open,3)).toEqual(open);
    expect(resumeWorldScan({...open,claimed_minute:3333},3)).toEqual({...open,claimed_minute:3333});
    const terminal = {completed_at:'2026-12-20T10:00:00.000Z',stop_reason:'quota'};
    expect(resumeWorldScan({...projection,...terminal},3)).toBe('new');
    expect(resumeWorldScan({...projection,...terminal,stop_reason:'unknown'},3)).toBe('invalid');
    for (const corrupt of [
      terminal,{requests:null},{requests:undefined},{requests:1},{requests:1.5},{attempts:-1},{next_page:1},
      {seen_ids:['one','one']},{seen_ids:[]},{items_seen:1},{new_count:3},{cursor:'https://example.org/token'},
    ]) expect(resumeWorldScan({...open,...corrupt},3)).toBe('invalid');
    expect(resumeWorldScan(open,2)).toBe('invalid');
  });

  it('accepts only direct platform links whose original id matches exactly', () => {
    expect(canonicalWorkUrl({...item, sourceUrl:item.sourceUrl + '/?token=hidden#part'})).toBe(item.sourceUrl);
    for (const sourceUrl of [
      'https://b23.tv/short', 'https://127.0.0.1/video/BV1xx411c7mD',
      'https://www.bilibili.com.example/video/BV1xx411c7mD', 'https://www.bilibili.com/bad/video/BV1xx411c7mD',
      'https://name@www.bilibili.com/video/BV1xx411c7mD', item.sourceUrl + '/other',
      item.sourceUrl.toLowerCase(), item.sourceUrl.replace('https:', 'http:'),
    ]) expect(() => canonicalWorkUrl({...item, sourceUrl})).toThrow('WORLD_SOURCE_INVALID');
    expect(() => canonicalWorkUrl({...item, platform:'douyin'})).toThrow('WORLD_SOURCE_INVALID');
  });

  it('keeps the exact Bilibili AV number from search without storing playback parameters', () => {
    const platformItemId = '117822780939669';
    const sourceUrl = 'https://www.bilibili.com/video/av' + platformItemId;
    const av = {...item, platformItemId, sourceUrl};
    expect(canonicalWorkUrl({...av, sourceUrl:sourceUrl+'?token=transient'})).toBe(sourceUrl);
    for (const url of [sourceUrl+'0', sourceUrl+'/nested', sourceUrl.replace('www.', 'user@www.'),
      sourceUrl.replace('bilibili.com','bilibili.com.example')]) {
      expect(() => canonicalWorkUrl({...av, sourceUrl:url})).toThrow('WORLD_SOURCE_INVALID');
    }
  });

  it('defaults off, requires a local explicit grant and returns only material from this snapshot', async () => {
    expect(await loadWorldProvider()).toBeUndefined();
    await expect(loadWorldProvider('https://example.com/feed')).rejects.toThrow('WORLD_SOURCE_INVALID');
    const dir = await mkdtemp(join(tmpdir(), 'world-input-'));
    const path = join(dir, 'input.json');
    try {
      await writeFile(path, JSON.stringify({items:[row]}));
      await expect(loadWorldProvider(path)).rejects.toThrow('WORLD_SOURCE_UNAUTHORIZED');
      await writeFile(path, JSON.stringify({authorized:true,items:[row]}));
      const provider = (await loadWorldProvider(path))!;
      expect(provider.platforms).toContain('bilibili');
      expect(await provider.list({...first, platform:'douyin'}, signal)).toEqual({items:[],hasMore:false});
      expect((await provider.list({...first, tagId:randomUUID()}, signal)).items).toEqual([]);
      expect((await provider.list(first, signal)).items).toEqual([{sourceUrl:item.sourceUrl,platformItemId:item.platformItemId}]);
      expect(await provider.detail(item,signal)).toMatchObject({
        title:'标题', publishedMs:0, parts:[{part:'subtitle',origin:'platform',text:row.subtitle}],
      });
      expect((await provider.detail({...item,sourceUrl:item.sourceUrl.replace('www.', 'm.')},signal)).title).toBe('标题');
      await expect(provider.detail({...item,platformItemId:'BV2'}, signal)).rejects.toMatchObject({blocked:true});
      await writeFile(path, Buffer.alloc(8 * 1024 * 1024 + 1));
      await expect(loadWorldProvider(path)).rejects.toThrow('WORLD_SOURCE_INVALID');
    } finally {
      await rm(dir, {recursive:true,force:true});
    }
  });

  it('separates metadata-only content, supplied transcription, and untouched article text', async () => {
    const provider = (change: object) => authorizedWorldProvider({authorized:true,items:[{...row,...change}]});
    expect((await provider({subtitle:'',transcript:''}).detail(item,signal)).parts).toEqual([]);
    expect((await provider({subtitle:''}).detail(item,signal)).parts)
      .toEqual([{part:'transcript',origin:'asr',text:row.transcript}]);
    const body = '正文&<花火>\r\n\r\n第 2 段。\t';
    expect((await provider({mediaKind:'article',subtitle:'',transcript:'',body}).detail(item,signal)).parts)
      .toEqual([{part:'body',origin:'platform',text:body}]);
    for (const change of [
      {accessMode:'private'}, {publishedMs:-1}, {publishedMs:1.1}, {topics:[5]}, {title:'\0'},
      {tagIds:[]}, {subtitle:'\ud801'}, {body:'跨材料'}, {title:'',description:'',subtitle:'',transcript:''},
    ]) expect(() => provider(change)).toThrow();
  });
});
