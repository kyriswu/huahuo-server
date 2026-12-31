import type { ProviderClient } from '../data-providers/request.js';
import { decimalId, requirePublic, noteToken } from '../platform-content/public.js';
import { justOnePaths, justOneSearch, type RecordCall } from '../data-providers/catalog.js';
import { list, object, string } from '../platform-content/normalize.js';
import { cards, checkResponse, collectionRequest, safely, validCursor } from './http.js';
import { biliManifest, biliPlayback, douyinCard, douyinVideo, noteCandidate, noteCard, requireWork } from './normalize.js';
import { canonicalWorkUrl, WorldProviderError, type CollectionAdapter, type Row, type WorldCandidate } from './types.js';

function douyinPage(data: Row) {
  checkResponse(object(data.result).success !== false);
  const config = object(data.business_config);
  const last = config.has_more === 0 || config.has_more === '0' || config.has_more === false;
  const page = cards(data.business_data ?? (last ? [] : undefined), douyinCard);
  if (last) return {...page, hasMore:false};
  const cursor = object(config.next_page).search_id;
  checkResponse(validCursor(cursor));
  return {...page, hasMore:true, cursor};
}

function notePage(data: Row,tokens?:Map<string,string>) {
  checkResponse(object(data.result).success !== false);
  const page = cards(data.items, row => row.model_type==='note' ? noteCard(row,tokens) : undefined);
  const more = data.has_more;
  return {...page, hasMore:page.rawCount > 0 && more !== 0 && more !== '0' && more !== false};
}

function bilibiliPage(wrapper: Row, pageNumber: number) {
  const data = object(wrapper.data);
  requirePublic(data);
  checkResponse(data.page == null || Number(data.page) === pageNumber);
  const page = cards(data.result, row => {
    // Keep the AV identity used by the other adapter, even when a card also has a BV number.
    const id = decimalId(row.aid);
    if (row.type !== 'video' || !id || !/^BV[a-zA-Z0-9]+$/u.test(string(row.bvid))) return;
    requirePublic(row);
    return {platformItemId:id, sourceUrl:'https://www.bilibili.com/video/av'+id};
  });
  const next = Number(data.next);
  const hasMore = page.rawCount > 0 && (next > pageNumber || Number(data.numPages) > pageNumber);
  return {...page, hasMore};
}

// V1 may contain a group of recommended notes. Only the requested, public video can trigger V6.
function selectedNote(rows: unknown, id: string, videoOnly: boolean) {
  for (const group of list(rows).map(object)) {
    const notes = videoOnly ? [group] : list(group.note_list).map(object);
    const note = notes.find(row => row.id === id);
    if (!note) continue;
    requirePublic(group, note, object(note.video), object(note.video_info_v2));
    requireWork((note.note_id == null || note.note_id === id) &&
      (note.type === 'video' || (!videoOnly && note.type === 'normal')));
    return note;
  }
  throw new WorldProviderError('WORLD_WORK_INVALID', true);
}

function bilibiliDetail(data: Row, id: string): WorldCandidate {
  const video = object(data.videoData), info = object(data.dash_info), dash = object(info.dash);
  const aid = decimalId(video.aid);
  // NO VIDEO is a billable success, but cannot qualify as a public work.
  requireWork(data.message !== 'NO VIDEO' && aid);
  requirePublic(data, object(data.ugc_season), info, dash);
  const {material, bvid, cids, declaredParts} = biliManifest({videoData:video}, id);
  const current = data.p === undefined ? 1 : Number(decimalId(data.p));
  const cid = cids[current-1];
  const declared = [data.cid, video.cid, info.cid, dash.cid].filter(value => value !== undefined);
  requireWork(cid && declared.every(value => decimalId(value) === cid) &&
    [data,info,dash].every(row => (row.bvid === undefined || row.bvid === bvid) &&
      (row.aid === undefined || decimalId(row.aid) === aid)));
  let urls: string[] = [];
  if (list(dash.audio).length) {
    requireWork(declared.length);
    try {
      // Never attach video segments, navigation links or one part's audio to a different part.
      urls = biliPlayback({...info, durl:[]}, {bvid, aid, cid});
    } catch (error) {
      if (!(error instanceof WorldProviderError) || error.code !== 'WORLD_PLAYBACK_UNAVAILABLE') throw error;
    }
  }
  return {material, mediaKey:bvid, declaredParts, media:cids.map(part => ({id:part, urls:part === cid ? urls : []}))};
}

export function createJustOneAdapter(client:ProviderClient<'justone'>,record?:RecordCall):CollectionAdapter {
  const request = collectionRequest(client,record);
  return {
    id:'justone',
    search({platform, keyword: term, page, cursor}, context) {
      return safely(context.signal, async () => {
        const keyword = term?.trim();
        checkResponse(keyword && Number.isSafeInteger(page) && page > 0);
        const params = {keyword, page:String(page)};
        if (platform === 'douyin') {
          const search: Record<string,string> = {...params, sortType:'_2'};
          if (page > 1) {
            checkResponse(validCursor(cursor));
            search.searchId = cursor;
          }
          return douyinPage(object(await request(justOneSearch.douyin, search, context)));
        }
        if (platform === 'xiaohongshu') {
          return notePage(object(await request(justOneSearch.xiaohongshu, {...params, sort:'time_descending'}, context)),context.noteTokens);
        }
        checkResponse(platform === 'bilibili');
        return bilibiliPage(object(await request(justOneSearch.bilibili, {...params, order:'pubdate'}, context)), page);
      });
    },
    detail(item, context) {
      return safely(context.signal, async () => {
        canonicalWorkUrl(item);
        const id = item.platformItemId;
        if (item.platform === 'xiaohongshu') {
          if (context.verifiedNote && (context.verifiedNote.videoId===id || item.candidate?.material.mediaKind==='video')) {
            const video=selectedNote(await request('/api/'+justOnePaths.noteVideo,{noteId:id},context),id,true);
            const result=noteCandidate(video,true);
            requireWork(result);
            const token=noteToken(video,video,id);
            if (token) context.noteTokens?.set(id,token);
            return result;
          }
          const note = selectedNote(await request('/api/'+justOnePaths.xiaohongshu, {noteId:id}, context), id, false);
          const result = noteCandidate(note, true);
          requireWork(result);
          const token=noteToken(note,note,id);
          if (note.type === 'video' && !result.media[0]?.urls.length) {
            if (context.verifiedNote) context.verifiedNote.videoId=id;
            const video = selectedNote(await request('/api/'+justOnePaths.noteVideo, {noteId:id}, context), id, true);
            const detail = noteCandidate(video, true);
            requireWork(detail);
            const signed=token ?? noteToken(video,video,id);
            if (signed) context.noteTokens?.set(id,signed);
            return {...result, media:detail.media};
          }
          if (token) context.noteTokens?.set(id,token);
          return result;
        }
        if (item.platform === 'douyin') {
          requireWork(decimalId(id));
          const data = object(await request('/api/'+justOnePaths.douyin, {videoId:id}, context));
          const result = douyinVideo(object(data.aweme_detail), id, true);
          requireWork(result);
          return result;
        }
        requireWork(item.platform === 'bilibili' && (decimalId(id) || /^BV[a-zA-Z0-9]+$/u.test(id)));
        const bvid = id.startsWith('BV') ? id : 'av'+id;
        return bilibiliDetail(object(await request('/api/'+justOnePaths.bilibili, {bvid}, context)), id);
      });
    },
  };
}
