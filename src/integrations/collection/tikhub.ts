import { tikHubPaths } from '../link-resolution/catalog.js';
import { object, string } from '../link-resolution/normalize.js';
import { cards, checkResponse, createRequest, checkEnvelope, rejected, safely, validCursor } from './http.js';
import { biliManifest, biliPlayback, decimalId, douyinCard, douyinVideo, noteCandidate, noteDetail,
  requirePublic, requireWork } from './normalize.js';
import { canonicalWorkUrl, type Card, type CollectionAdapter, type Row } from './types.js';

const paths = {
  douyinSearch:'/api/v1/douyin/search/fetch_video_search_v2',
  noteSearch:'/api/v1/xiaohongshu/app_v2/search_notes',
  noteDetail:'/api/v1/xiaohongshu/app_v2/get_note_detail',
  biliSearch:'/api/v1/bilibili/app/fetch_search_by_type',
  biliDetail:'/api/v1/bilibili/app/fetch_one_video',
};

function biliCard(row:Row):Card|undefined {
  const id = decimalId(row.param), av = object(row.av);
  if (!id || row.goto!=='av' || !row.av || (av.aid!=null && decimalId(av.aid)!==id)) return;
  requirePublic(row,av,object(av.rights));
  return {platformItemId:id,sourceUrl:'https://www.bilibili.com/video/av'+id};
}

function noteCard(row:Row):Card|undefined {
  const note = object(row.note ?? row.note_card);
  const id = string(note.id ?? note.note_id);
  if ((row.model_type!=null && row.model_type!=='note') || !/^[a-f0-9]{24}$/iu.test(id) ||
      (note.type!=='normal' && note.type!=='video') ||
      [row.id,row.note_id,note.id,note.note_id].some(value=>value!=null && value!==id)) return;
  requirePublic(row,object(note.video),object(note.video_info_v2));
  const candidate = noteCandidate(note,false);
  return {platformItemId:id,sourceUrl:'https://www.xiaohongshu.com/explore/'+id,...(candidate && {candidate})};
}

// Persist only the documented continuation fields. Never pass a response
// object back as a query, even if the stored cursor has been modified.
function continuation(value:unknown):Row {
  checkResponse(validCursor(value));
  try { return object(JSON.parse(value)); }
  catch { return {}; }
}

function noteSession(data:Row) {
  const {search_id,search_session_id} = data;
  checkResponse(validCursor(search_id) && validCursor(search_session_id));
  return {search_id,search_session_id};
}

function douyinSession(data:Row) {
  const cursor = Number(decimalId(data.cursor));
  const {search_id,backtrace=''} = data;
  checkResponse(Number.isSafeInteger(cursor) && cursor>0 && validCursor(search_id) &&
    (backtrace==='' || validCursor(backtrace)));
  return {cursor,search_id,backtrace};
}

const finished = (value:unknown) => value===false || value===0 || value==='0';

export function createTikHubAdapter(token:string,fetchImpl:typeof fetch=fetch):CollectionAdapter {
  const request = createRequest({
    vendor:'tikhub',
    origin:'https://api.tikhub.io',
    authorize(_url,headers) { headers.set('Authorization','Bearer '+token); },
    unwrap(body,response) {
      if (body.code!==200) rejected(response.status,response,body.code);
      const wrapper = object(body.data);
      if (!('data' in wrapper)) return body.data;
      checkEnvelope(wrapper);
      return wrapper.data;
    },
  },fetchImpl);
  return {
    id:'tikhub',
    search({platform,keyword: term, page, cursor},context) {
      return safely(context.signal,async()=>{
        const keyword = term?.trim();
        checkResponse(keyword && Number.isSafeInteger(page) && page>0);
        if (platform==='bilibili') {
          const params:Record<string,string> = {keyword,search_type:'video',order:'1',page_size:'20'};
          if (page>1) {
            checkResponse(validCursor(cursor));
            params.cursor = cursor;
          }
          const data = object(await request(paths.biliSearch,params,context));
          checkResponse(object(data.result).success!==false);
          const result = cards(data.items,biliCard);
          const next = object(data.pagination).next;
          if (next==null || next==='') return {...result,hasMore:false};
          checkResponse(validCursor(next));
          return {...result,hasMore:true,cursor:next};
        }
        if (platform==='xiaohongshu') {
          // Search notes reuses the first page's session ID on all later pages.
          const session = page>1 ? noteSession(continuation(cursor)) : undefined;
          const data = object(await request(paths.noteSearch,{keyword,page:String(page),sort_type:'time_descending',...session},context));
          checkResponse(object(data.result).success!==false);
          const result = cards(data.items,noteCard);
          if (!result.rawCount || finished(data.has_more)) return {...result,hasMore:false};
          const next = JSON.stringify(session ?? noteSession(data));
          checkResponse(validCursor(next));
          return {...result,hasMore:true,cursor:next};
        }
        checkResponse(platform==='douyin');
        const session = page>1 ? douyinSession(continuation(cursor)) : {cursor:0,search_id:'',backtrace:''};
        const data = object(await request(paths.douyinSearch,{
          keyword,sort_type:'2',publish_time:'0',filter_duration:'0',content_type:'1',...session,
        },context,'POST'));
        checkResponse(object(data.result).success!==false);
        const config = object(data.business_config);
        const last = finished(config.has_more ?? data.has_more);
        const result = cards(data.business_data ?? (last?[]:undefined),douyinCard);
        if (last) return {...result,hasMore:false};
        const next = JSON.stringify(douyinSession({...data,...config,...object(config.next_page)}));
        checkResponse(validCursor(next));
        return {...result,hasMore:true,cursor:next};
      });
    },
    detail(item,context) {
      return safely(context.signal,async()=>{
        canonicalWorkUrl(item);
        const id = item.platformItemId;
        if (item.platform==='xiaohongshu') return noteDetail(await request(paths.noteDetail,{note_id:id},context),id);
        if (item.platform==='douyin') {
          requireWork(decimalId(id));
          const data = object(await request(tikHubPaths.douyin,{aweme_id:id,need_anchor_info:'false'},context));
          const result = douyinVideo(object(data.aweme_detail),id);
          requireWork(result);
          return result;
        }
        requireWork(item.platform==='bilibili');
        const data = await request(paths.biliDetail,id.startsWith('BV') ? {bv_id:id} : {av_id:id},context);
        const {material,bvid,cids} = biliManifest(object(data),id);
        return {material,mediaKey:bvid,media:cids.map(id=>({id,urls:[]}))};
      });
    },
    resolveMedia(item,candidate,part,context) {
      return safely(context.signal,async()=>{
        canonicalWorkUrl(item);
        const bvid = candidate.mediaKey, cid = part.id;
        requireWork(item.platform==='bilibili' && bvid && /^BV[a-zA-Z0-9]+$/u.test(bvid) &&
          (!item.platformItemId.startsWith('BV') || item.platformItemId===bvid) &&
          decimalId(cid) && candidate.media.some(segment=>segment.id===cid));
        const data = object(await request(tikHubPaths.bilibiliPlay,{bv_id:bvid,cid},context));
        return biliPlayback(data,{bvid,cid,aid:decimalId(item.platformItemId) || undefined});
      });
    },
  };
}
