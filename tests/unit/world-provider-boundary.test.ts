import { ProviderClient } from '../../src/integrations/data-providers/request.js';
import { describe, expect, it } from 'vitest';
import { createJustOneAdapter } from '../../src/integrations/collection/justone.js';
import { createTikHubAdapter } from '../../src/integrations/collection/tikhub.js';
import type { WorldCandidate } from '../../src/integrations/collection/types.js';
import { defaultProviders } from '../../src/modules/data-providers/collection.js';
import { collectionRoute } from '../../src/modules/external-world/routing.js';

const noteId = '697c0eee000000000a03c308';
const xhs = {platform:'xiaohongshu',platformItemId:noteId,sourceUrl:'https://www.xiaohongshu.com/explore/'+noteId} as const;
const bili = {platform:'bilibili',platformItemId:'123',sourceUrl:'https://www.bilibili.com/video/av123'} as const;
const bvid = 'BV1L7SFzvEvh';
const arc = {bvid,aid:123,state:0,rights:{pay:0},title:'测试',videos:1};
const page = {page:1,cid:111};
const track = {baseUrl:'https://upos-sz-mirrorcos.bilivideo.com/111.m4s'};
const part = {id:'111',urls:[]};
const candidate:WorldCandidate = {mediaKey:bvid,media:[part],material:{
  title:'测试',description:'',author:'',coverUrl:'',mediaKind:'video',topics:[],publishedMs:0,parts:[],accessMode:'public',
}};
const context = {signal:new AbortController().signal};

function tik(data:unknown) {
  return createTikHubAdapter(new ProviderClient('tikhub','fixture',async()=>Response.json({code:200,data:{code:0,data}})));
}

describe('collection boundary with simulated vendor responses',()=>{
  it.each([
    {bvid:'BV1Other',arc,pages:[page]},
    {arc,pages:[{aid:234,page}]},
    {arc,pages:[{cid:222,page}]},
  ])('rejects conflicting Bilibili archive or page wrappers %#',async data=>{
    await expect(tik(data).detail!(bili,context)).rejects.toMatchObject({code:'WORLD_WORK_INVALID',blocked:true});
  });

  it.each([
    {dash:{bvid:'BV1Other',audio:[track]}},
    {dash:{aid:456,audio:[track]}},
    {dash:{is_preview:1,audio:[track]}},
    {dash:{audio:[{...track,cid:222}]}},
    {durl:[{url:track.baseUrl,is_partial:true}]},
  ])('never returns playback for a different or restricted part %#',async data=>{
    const adapter = tik({bvid,cid:111,...data});
    await expect(adapter.resolveMedia!(bili,candidate,part,context)).rejects.toMatchObject({blocked:true});
  });

  it('accepts matching nested declarations and keeps quality IDs independent of the CID',async()=>{
    const adapter = tik({bvid,cid:111,dash:{bvid,aid:'123',audio:[{...track,id:30216,cid:'111'}]}});
    await expect(adapter.resolveMedia!(bili,candidate,part,context)).resolves.toEqual([track.baseUrl]);
  });

  it('supports a BV-only request without an AV declaration',async()=>{
    const item = {...bili,platformItemId:bvid,sourceUrl:'https://www.bilibili.com/video/'+bvid};
    const detail = tik({arc:{...arc,aid:undefined},pages:[page]});
    const work = await detail.detail!(item,context);
    const adapter = tik({bvid,cid:111,dash:{audio:[track]}});
    await expect(adapter.resolveMedia!(item,work,part,context)).resolves.toEqual([track.baseUrl]);
  });

  it('binds JustOneAPI embedded audio to the AV of the verified archive',async()=>{
    const data = {videoData:{...arc,pages:[page]},cid:111,dash_info:{dash:{audio:[{...track,aid:456}]}}};
    const adapter = createJustOneAdapter(new ProviderClient('justone','fixture',async()=>Response.json({code:0,data})));
    await expect(adapter.detail!(bili,context)).rejects.toMatchObject({code:'WORLD_WORK_INVALID',blocked:true});
  });

  it('invalidates only Bilibili playback cached before nested identity checks',()=>{
    for (const platform of ['douyin','xiaohongshu','bilibili'] as const) {
      const {search,detail,fallback,media} = defaultProviders(platform);
      const legacy = JSON.stringify([platform,search,detail,fallback,media]);
      const route = collectionRoute({adapters:{},cacheSecret:'fixture'},platform,undefined);
      expect(route.cacheVersion===legacy).toBe(platform!=='bilibili');
    }
  });

  it.each(['tikhub','justone'])('does not silently finish a malformed %s text note as image-only',async vendor=>{
    const read = (fields:Record<string,unknown>)=>{
      const data = [{note_list:[{id:noteId,type:'normal',title:'图文',...fields}]}];
      const adapter = vendor==='tikhub' ? tik(data) :
        createJustOneAdapter(new ProviderClient('justone','fixture',async()=>Response.json({code:0,data})));
      return adapter.detail!(xhs,context);
    };
    const images_list = [{url:'https://example.com/image.jpg'}];
    for (const fields of [{desc:{text:'正文'},images_list},{desc:123},{},{images_list:[{url:''}]}]) {
      await expect(read(fields)).rejects.toMatchObject({code:'WORLD_PROVIDER_RESPONSE_INVALID',blocked:false});
    }
    await expect(read({images_list})).resolves.toMatchObject({material:{parts:[]}});
    await expect(read({desc:''})).resolves.toMatchObject({material:{parts:[]}});
    await expect(read({desc:' 原文\n'})).resolves.toMatchObject({material:{parts:[{text:' 原文\n'}]}});
  });
});
