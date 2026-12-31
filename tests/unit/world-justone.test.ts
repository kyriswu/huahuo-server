import { ProviderClient } from '../../src/integrations/data-providers/request.js';
import { describe, expect, it, vi } from 'vitest';
import { createJustOneAdapter } from '../../src/integrations/collection/justone.js';
import { WorldProviderError } from '../../src/integrations/collection/types.js';

const aid = '117822780939669', bvid = 'BV1L7SFzvEvh';
const bili = {platform:'bilibili', platformItemId:aid, sourceUrl:'https://www.bilibili.com/video/av'+aid} as const;
const input = {platform:bili.platform, keyword:'球类', tagId:'topic', page:1, offset:0, limit:2};
const videoData = {aid:Number(aid), bvid, title:'网球', state:0, rights:{pay:0}, videos:2,
  pages:[{page:2,cid:222},{page:1,cid:111}]};
const audio = 'https://cdn.bilivideo.com/audio.m4s?sign=temporary';
const dash = {audio:[{baseUrl:audio, codecs:'mp4a.40.2'}]};
const data = {cid:111, p:1, bvid, videoData, dash_info:{dash}};
const note = {id:'697c0eee000000000a03c308', type:'normal', title:'露营', desc:'完整正文'};
const xhs = {platform:'xiaohongshu', platformItemId:note.id, sourceUrl:'https://www.xiaohongshu.com/explore/'+note.id} as const;

function fixture(...replies: unknown[]) {
  const http = vi.fn<typeof fetch>(async () => Response.json({code:0, data:replies.shift()}));
  const adapter = createJustOneAdapter(new ProviderClient('justone','fixture', http));
  const beforeRequest = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  const context = {signal:new AbortController().signal, beforeRequest};
  const url = (n = 0) => new URL(String(http.mock.calls[n]![0]));
  return {adapter, context, http, url};
}

describe('JustOneAPI collection adapter with simulated responses', () => {
  it('requests newest works by page and shares numeric AV identities across vendors', async () => {
    const video = {type:'video', aid:Number(aid), bvid};
    const {adapter, context, url} = fixture({code:0, data:{page:1,numPages:2,next:0,result:[
      video, {...video,type:'course'}, {...video,is_ad:1}, {...video,aid:0}, {...video,bvid:''},
    ]}}, {code:0, data:{page:2,numPages:2,next:0,result:[]}});
    expect(await adapter.search!(input, context)).toEqual({items:[{platformItemId:aid,sourceUrl:bili.sourceUrl}],
      rawCount:5, hasMore:true});
    expect(url().pathname).toBe('/api/bilibili/search-video/v2');
    expect(Object.fromEntries(url().searchParams)).toEqual({keyword:'球类', order:'pubdate', page:'1', token:'fixture'});
    expect((await adapter.search!({...input,page:2}, context)).hasMore).toBe(false);
    expect(url(1).searchParams.get('page')).toBe('2');
  });

  it('looks up AV or BV directly and only attaches DASH audio to the verified CID', async () => {
    const {adapter, context, http, url} = fixture(data, {...data, cid:222, p:2});
    const candidate = await adapter.detail!(bili, context);
    expect(url().pathname).toBe('/api/bilibili/get-video-detail/v2');
    expect(url().searchParams.get('bvid')).toBe('av'+aid);
    expect(candidate.mediaKey).toBe(bvid);
    expect(candidate.media).toEqual([{id:'111', urls:[audio]}, {id:'222', urls:[]}]);
    expect(JSON.stringify(candidate.material)).not.toContain('temporary');
    const bv = {...bili, platformItemId:bvid, sourceUrl:'https://www.bilibili.com/video/'+bvid};
    expect((await adapter.detail!(bv, context)).media).toEqual([{id:'111', urls:[]}, {id:'222', urls:[audio]}]);
    expect(url(1).searchParams.get('bvid')).toBe(bvid);
    expect(http).toHaveBeenCalledTimes(2);
  });

  it('keeps the manifest for independent stream lookup without ever using a full video', async () => {
    const {adapter, context} = fixture({...data, dash_info:{dash:{audio:[{baseUrl:audio,codecs:'opus'}]},
      durl:[{url:'https://cdn.bilivideo.com/full.mp4'}]}});
    expect((await adapter.detail!(bili, context)).media).toEqual([{id:'111',urls:[]},{id:'222',urls:[]}]);
  });

  it.each([
    {message:'NO VIDEO'}, {...data,bvid:'BV1Other'}, {...data,videoData:{...videoData,aid:123}},
    {...data,p:2}, {...data,cid:undefined}, {...data,dash_info:{dash,cid:222}},
    {...data,dash_info:{dash,is_preview_play:true}}, {...data,videoData:{...videoData,rights:{pay:1}}},
  ])('blocks invalid, restricted or mismatched Bilibili detail %#', async payload => {
    const {adapter, context, http} = fixture(payload);
    await expect(adapter.detail!(bili, context)).rejects.toMatchObject({blocked:true});
    expect(http).toHaveBeenCalledTimes(1);
  });

  it('returns only the requested full XHS note and does not pay for V6 for a text note', async () => {
    const {adapter, context, http, url} = fixture([{note_list:[{...note,id:'other',desc:'推荐笔记'},note]}]);
    expect((await adapter.detail!(xhs, context)).material.parts).toEqual([{part:'body',origin:'platform',text:'完整正文'}]);
    expect(url().pathname).toBe('/api/xiaohongshu/get-note-detail/v1');
    expect(url().searchParams.get('noteId')).toBe(note.id);
    expect(http).toHaveBeenCalledTimes(1);
  });

  it('requests V6 only for an identified public video without media, and checks the guard again', async () => {
    const v1 = [{note_list:[{...note,type:'video'}]}];
    const master = 'https://sns-video-hw.xhscdn.com/v.mp4';
    const v6 = [{...note,type:'video',video_info_v2:{media:{stream:{h264:[{master_url:master}]}}}}];
    const {adapter, context, url} = fixture(v1, v6);
    expect((await adapter.detail!(xhs, context)).media).toEqual([{id:'0',urls:[master]}]);
    expect(url(1).pathname).toBe('/api/xiaohongshu/get-note-detail/v6');
    expect(context.beforeRequest).toHaveBeenCalledTimes(2);
    const paused = fixture(v1);
    paused.context.beforeRequest.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new WorldProviderError('WORLD_SOURCE_PAUSED'));
    await expect(paused.adapter.detail!(xhs, paused.context)).rejects.toThrow('WORLD_SOURCE_PAUSED');
    expect(paused.http).toHaveBeenCalledTimes(1);
  });

  it.each([{is_private:true},{is_paid:1},{note_id:'wrong'},{id:'other'},{type:'unknown'}])(
    'rejects unverified or restricted notes before a second paid lookup %#', async extra => {
      const {adapter, context, http} = fixture([{note_list:[{...note,type:'video',...extra}]}]);
      await expect(adapter.detail!(xhs, context)).rejects.toMatchObject({blocked:true});
      expect(http).toHaveBeenCalledTimes(1);
    });
});
