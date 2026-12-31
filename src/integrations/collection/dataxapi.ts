import { mediaUrl } from '../../lib/link-extraction/index.js';
import { dataXPaths, dataXSearch, sources, type RecordCall } from '../data-providers/catalog.js';
import type { ProviderClient } from '../data-providers/request.js';
import { object, string, list } from '../platform-content/normalize.js';
import { cards, checkResponse, collectionRequest, requireDataXPublic, safely, validCursor } from './http.js';
import { decimalId } from '../platform-content/public.js';
import { biliPlayback, cover, requireWork, tags } from './normalize.js';
import { canonicalWorkUrl, WorldProviderError, type CollectionAdapter, type Row, type WorldCandidate,
  type WorldItem } from './types.js';

function match(item:WorldItem,row:Row) {
  requireWork(row.id===item.platformItemId);
  if (row.url!=null) canonicalWorkUrl({...item,sourceUrl:string(row.url)});
}

function candidate(item:WorldItem,row:Row,detail:boolean):WorldCandidate|undefined {
  const video=row.type==='video', ext=object(row.ext);
  if (!video) {
    if (!detail) return; // Search text is an excerpt, even in the full view.
    requireWork(item.platform==='xiaohongshu' && (row.type==='image' || row.type==='text' || row.type==='article'));
  }
  const url=mediaUrl(ext.video_url);
  if (video && !url) return;
  const text=string(row.text);
  const images=list(row.images);
  if (!video && !text.trim()) {
    checkResponse(row.type==='image' && (row.text==null || typeof row.text==='string') && images.some(v=>mediaUrl(v)));
  }
  const published=Date.parse(string(row.published_at));
  const title=string(row.title).trim() || text.trim().slice(0,256) || sources[item.platform]+(video?'视频':'图文');
  return {
    material:{
      title,description:video?text:'',author:string(object(row.author).name),
      publishedMs:published>0?published:0,coverUrl:cover(ext.cover_url??images[0]),
      mediaKind:video?'video':'article',topics:tags(list(row.hashtags)),accessMode:'public',
      parts:!video && text.trim()?[{part:'body',origin:'platform',text}]:[],
    },
    media:url && video?[{id:'0',urls:[url.replace(/^http:/iu,'https:')]}]:[],
  };
}

function card(platform:WorldItem['platform'],row:Row) {
  requireDataXPublic(row);
  const id=string(row.id);
  if (platform==='bilibili') {
    const av=decimalId(object(row.ext).aid);
    if (row.type!=='video') return;
    if (!av || !/^BV[a-zA-Z0-9]+$/u.test(id)) return;
    if (row.url!=null) canonicalWorkUrl({platform,platformItemId:id,sourceUrl:string(row.url)});
    return {platformItemId:av,sourceUrl:'https://www.bilibili.com/video/av'+av};
  }
  if (platform==='douyin' ? !decimalId(id) || row.type!=='video' :
    !/^[a-f0-9]{24}$/iu.test(id) || !['video','text','image','article'].includes(string(row.type))) return;
  const sourceUrl=(platform==='douyin'?'https://www.douyin.com/video/':'https://www.xiaohongshu.com/explore/')+id;
  const item={platform,platformItemId:id,sourceUrl};
  if (row.url!=null) canonicalWorkUrl({...item,sourceUrl:string(row.url)});
  const work=candidate(item,row,false);
  return {platformItemId:id,sourceUrl,...(work && {candidate:work})};
}

export function createDataXAdapter(client:ProviderClient<'dataxapi'>,record?:RecordCall):CollectionAdapter {
  const request=collectionRequest(client,record);
  return {
    id:'dataxapi',
    search({platform,keyword,page,cursor},ctx) {
      return safely(ctx.signal,async()=>{
        checkResponse(keyword.trim() && Number.isSafeInteger(page) && page>0 &&
          (page===1?cursor===undefined:validCursor(cursor)));
        const body=object(await request(dataXSearch[platform],{
          query:keyword.trim(),sort:'latest',view:'full',...(cursor && {cursor}),
        },ctx));
        const items=cards(object(body.data).items,row=>{
          try { return card(platform,row); }
          catch (error) {
            if (error instanceof WorldProviderError && error.code==='WORLD_SOURCE_INVALID') return;
            throw error;
          }
        });
        const {has_more:more,next_cursor:next}=object(body.page);
        checkResponse(typeof more==='boolean');
        if (!more) return {...items,hasMore:false};
        checkResponse(validCursor(next));
        return {...items,hasMore:true,cursor:next};
      });
    },
    detail(item,ctx) {
      return safely(ctx.signal,async()=>{
        canonicalWorkUrl(item);
        requireWork(item.platform!=='bilibili');
        const params={id:item.platformItemId,view:'full'};
        const video=item.platform==='xiaohongshu' &&
          (item.candidate?.material.mediaKind==='video' || ctx.verifiedNote?.videoId===item.platformItemId);
        const read=async (path:string)=>{
          const body=object(await request(path,params,ctx));
          const row=object(object(body.data).item);
          checkResponse(string(row.id));
          match(item,row);
          if (path===dataXPaths.noteVideo || item.platform==='douyin') requireWork(row.type==='video');
          if (item.platform==='xiaohongshu' && ctx.verifiedNote && row.type==='video') ctx.verifiedNote.videoId=item.platformItemId;
          return candidate(item,row,true);
        };
        let work=await read(video?dataXPaths.noteVideo:dataXPaths[item.platform]);
        if (!work && !video && item.platform==='xiaohongshu') work=await read(dataXPaths.noteVideo);
        if (!work) throw new WorldProviderError('WORLD_PLAYBACK_UNAVAILABLE');
        return work;
      });
    },
    resolveMedia(item,work,part,ctx) {
      return safely(ctx.signal,async()=>{
        canonicalWorkUrl(item);
        const bvid=work.mediaKey, cid=part.id;
        requireWork(item.platform==='bilibili' && bvid && /^BV[a-zA-Z0-9]+$/u.test(bvid) &&
          (!item.platformItemId.startsWith('BV') || bvid===item.platformItemId) && decimalId(cid) &&
          work.declaredParts===1 && work.media.length===1 && work.media[0]?.id===cid);
        const body=object(await request(dataXPaths.bilibili,{id:bvid,view:'full'},ctx));
        const data=object(object(body.data).item);
        requireWork(data.post_id===bvid && data.type==='video' && (data.cid==null || decimalId(data.cid)===cid));
        const audio=list(data.files).map(object).filter(file=>file.kind==='audio' &&
          (!file.codec || /^(aac|mp4a)/iu.test(string(file.codec)))).map(file=>{
            requireDataXPublic(file);
            requireWork(file.cid==null || decimalId(file.cid)===cid);
            return {baseUrl:file.url,backupUrl:file.backup_urls,bandwidth:file.bitrate};
          });
        return biliPlayback({bvid,cid,dash:{audio}},{bvid,cid,requireCidFilename:true});
      });
    },
  };
}
