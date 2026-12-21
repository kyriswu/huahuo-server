import { describe, expect, it, vi } from 'vitest';
import { createTikHubAdapter } from '../../src/integrations/collection/tikhub.js';
import { WorldProviderError } from '../../src/integrations/collection/types.js';

const first = {tagId:'example',path:['运动','球类','网球'],page:1,offset:0,limit:2};
const dy = {...first,platform:'douyin'} as const;
const xhs = {...first,platform:'xiaohongshu'} as const;
const id = '7372484719365098803';
const noteId = '697c0eee000000000a03c308';
const aweme = {
  aweme_id:id,aweme_type:0,status:{is_delete:false,is_private:false},desc:'发球训练',
  video:{play_addr:{url_list:['https://v1.zjcdn.com/test.mp4']}},
};
const dyItem = {platform:dy.platform,platformItemId:id,sourceUrl:'https://www.douyin.com/video/'+id};
const note = {type:'normal',id:noteId,title:'场地',desc:'预览'};
const noteSession = {search_id:'initial',search_session_id:'session'};

function fixture(...responses:unknown[]) {
  const fetchImpl = vi.fn<typeof fetch>(async()=>{
    const value = responses.shift();
    return Response.json({code:200,data:{code:0,data:value}});
  });
  const adapter = createTikHubAdapter('fixture',fetchImpl);
  const context = {signal:new AbortController().signal,beforeRequest:vi.fn(async()=>{})};
  const url = (i=0)=>new URL(String(fetchImpl.mock.calls[i]![0]));
  const init = (i=0)=>fetchImpl.mock.calls[i]![1]!;
  return {adapter,fetchImpl,context,url,init};
}

describe('TikHub collection adapter using synthetic vendor responses',()=>{
  it('posts a video-only search, preserves the numeric cursor and does not replay unrelated fields',async()=>{
    const next = {cursor:8,search_id:'page-two',backtrace:'trace'};
    const {adapter,context,url,init} = fixture({
      business_config:{has_more:1,next_page:{...next,keyword:'unrelated',secret:'ignore'}},
      business_data:[{type:1,data:{aweme_info:aweme}},{type:1,data:{aweme_info:{...aweme,is_ad:true}}}],
    },{has_more:0,business_data:[]});
    const page = await adapter.search!(dy,context);
    expect(page.items).toMatchObject([{platformItemId:id,sourceUrl:dyItem.sourceUrl,
      candidate:{media:[{id:'0',urls:aweme.video.play_addr.url_list}]}}]);
    expect(page.rawCount).toBe(2);
    expect(page.hasMore).toBe(true);
    expect(url().href).toBe('https://api.tikhub.io/api/v1/douyin/search/fetch_video_search_v2');
    expect(init().method).toBe('POST');
    expect(new Headers(init().headers).get('authorization')).toBe('Bearer fixture');
    expect(new Headers(init().headers).get('content-type')).toBe('application/json');
    const params = {keyword:'网球',sort_type:'2',publish_time:'0',filter_duration:'0',content_type:'1'};
    expect(JSON.parse(String(init().body))).toEqual({...params,cursor:0,search_id:'',backtrace:''});
    expect(JSON.parse(page.cursor!)).toEqual(next);
    const last = await adapter.search!({...dy,page:2,cursor:page.cursor},context);
    expect(JSON.parse(String(init(1).body))).toEqual({...params,...next});
    expect(last).toEqual({items:[],rawCount:0,hasMore:false});
    expect(context.beforeRequest).toHaveBeenCalledTimes(2);
  });

  it('reads Douyin detail only when the exact video and status are verified',async()=>{
    const {adapter,context,url} = fixture(
      {aweme_detail:aweme},{aweme_detail:{...aweme,aweme_id:'1'}},
      {aweme_detail:{...aweme,status:{is_private:true}}},{aweme_detail:{...aweme,status:{}}},
    );
    const video = await adapter.detail!(dyItem,context);
    expect(video.material.title).toBe('发球训练');
    expect(url().pathname).toBe('/api/v1/douyin/web/fetch_one_video');
    expect(url().searchParams.get('aweme_id')).toBe(id);
    for (let i=0;i<3;i++) await expect(adapter.detail!(dyItem,context)).rejects.toMatchObject({blocked:true});
  });

  it('keeps the initial Xiaohongshu session across pages and never stores text previews',async()=>{
    const card = {model_type:'note',note};
    const {adapter,context,url} = fixture(
      {...noteSession,has_more:true,items:[card,{...card,is_paid:true},{...card,id:'b'.repeat(24)},{model_type:'ad',note}]},
      {items:[card],has_more:1,search_id:'other'},
      {items:[card],has_more:false},
    );
    const start = await adapter.search!(xhs,context);
    expect(start.items).toEqual([{platformItemId:noteId,sourceUrl:'https://www.xiaohongshu.com/explore/'+noteId}]);
    expect(url().pathname).toBe('/api/v1/xiaohongshu/app_v2/search_notes');
    const params = {keyword:'网球',sort_type:'time_descending'};
    expect(Object.fromEntries(url().searchParams)).toEqual({...params,page:'1'});
    const second = await adapter.search!({...xhs,page:2,cursor:start.cursor},context);
    expect(second.cursor).toBe(start.cursor);
    expect(Object.fromEntries(url(1).searchParams)).toEqual({...params,page:'2',...noteSession});
    const last = await adapter.search!({...xhs,page:3,cursor:second.cursor},context);
    expect(last.hasMore).toBe(false);
    expect(Object.fromEntries(url(2).searchParams)).toEqual({...params,page:'3',...noteSession});
  });

  it('rejects ambiguous or foreign continuation data before charging another call',async()=>{
    const {adapter,context,fetchImpl} = fixture();
    for (const input of [
      {...dy,cursor:JSON.stringify(noteSession)},
      {...xhs,cursor:JSON.stringify({search_id:'id',cursor:10})},
      {...xhs,cursor:'not-json'},
      {...dy,cursor:JSON.stringify({search_id:'id',cursor:1,backtrace:'https://example.invalid/'})},
    ]) {
      await expect(adapter.search!({...input,page:2},context)).rejects.toMatchObject({code:'WORLD_PROVIDER_RESPONSE_INVALID'});
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(context.beforeRequest).not.toHaveBeenCalled();
  });

  it('blocks a Bilibili CID outside the selected manifest even with syntactically valid IDs',async()=>{
    const {adapter,context,fetchImpl} = fixture({arc:{
      aid:123,bvid:'BVTest',state:0,rights:{pay:0},title:'训练',pages:[{page:1,cid:111}],
    }});
    const item = {platform:'bilibili',platformItemId:'123',sourceUrl:'https://www.bilibili.com/video/av123'} as const;
    const candidate = await adapter.detail!(item,context);
    await expect(adapter.resolveMedia!(item,candidate,{id:'222',urls:[]},context)).rejects.toMatchObject({blocked:true});
    context.beforeRequest.mockRejectedValueOnce(new WorldProviderError('WORLD_SOURCE_PAUSED'));
    await expect(adapter.resolveMedia!(item,candidate,candidate.media[0]!,context)).rejects.toThrow('WORLD_SOURCE_PAUSED');
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
