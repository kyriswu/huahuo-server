import type { AppConfig } from '../../config/config.js';
import { createJustOneRequest, createTikHubRequest } from '../../integrations/collection/http.js';
import { decimalId, requirePublic } from '../../integrations/collection/normalize.js';
import { justOneSearch, tikHubCollection, justOnePaths, tikHubPaths, type RecordAccess } from '../../integrations/data-providers/catalog.js';
import { list, object, string } from '../../integrations/link-resolution/normalize.js';
import { canLookup } from './candidate.js';
import { accessPolicies } from '../data-providers/access.js';
import { isAllowedLink } from './probe.js';
import type { Lookup } from './types.js';

type Settings = Pick<AppConfig,'justOneApiToken'|'tikHubApiToken'|'externalLinkProviders'>;
type Row = Record<string,unknown>;

// Use the configured supplier’s signed address or title for this exact public note.
function noteDetail(data:unknown,id:string) {
  for (const group of (Array.isArray(data) ? data : [data]).map(object)) {
    const items=list(group.note_list ?? group.items ?? [group]);
    for (const entry of items.map(object)) {
      const note=object(entry.note ?? entry.note_card ?? entry);
      if ((note.id ?? note.note_id)!==id ||
          [entry.id,entry.note_id,note.note_id].some(value=>value!=null && value!==id)) continue;
      requirePublic(group,entry,note,object(note.video),object(note.video_info_v2));
      const signed=noteAddress(note,entry,id);
      if (signed) return {signed};
      const title=string(note.title).trim();
      if (title && title.length<=240 && !/[\p{Cc}]/u.test(title)) return {title};
    }
  }
}

function noteAddress(note:Row,entry:Row,id:string) {
  if (note.xsec_token && entry.xsec_token && note.xsec_token!==entry.xsec_token) return;
  const token=string(note.xsec_token ?? entry.xsec_token);
  if (!token || token.length>2048 || /[\p{Cc}\s]/u.test(token)) return;
  const query=new URLSearchParams({xsec_token:token,xsec_source:'pc_search'});
  return 'https://www.xiaohongshu.com/discovery/item/'+id+'?'+query;
}

function noteLink(data: Row, id: string) {
  if (object(data.result).success === false) return;
  for (const row of list(data.items).map(object)) {
    const note = object(row.note ?? row.note_card);
    if ((row.model_type != null && row.model_type !== 'note') || (note.id ?? note.note_id) !== id ||
        [row.id,row.note_id,note.note_id].some(value => value != null && value !== id)) continue;
    requirePublic(row,note,object(note.video),object(note.video_info_v2));
    const signed=noteAddress(note,row,id);
    if (signed) return signed;
  }
}

function douyinLink(data: Row, id: string) {
  const work = object(data.aweme_detail);
  if (decimalId(work.aweme_id) !== id) return;
  requirePublic(work,object(work.status));
  const url = string(work.share_url) || string(object(work.share_info).share_url);
  if (isAllowedLink('douyin',url)) return url;
}

// Import credentials alone do not authorize a share lookup. Keep both steps
// on the same access provider and charge at most one request per step.
export function createLinkProvider(config: Settings, fetchImpl: typeof fetch = fetch, record?:RecordAccess): Lookup {
  const justOne=config.justOneApiToken && createJustOneRequest(config.justOneApiToken,fetchImpl);
  const tikHub=config.tikHubApiToken && createTikHubRequest(config.tikHubApiToken,fetchImpl);
  return async (target,signal) => {
    signal.throwIfAborted();
    const {platform,itemId}=target;
    if (!canLookup(target) || !itemId) return;
    const selected=config.externalLinkProviders?.[platform];
    if (!selected || !accessPolicies[platform].providers.includes(selected)) return;
    const request=selected==='justone' ? justOne : selected==='tikhub' ? tikHub : undefined;
    if (!request) return;
    const call=async<T>(path:string,params:Record<string,string|number>,parse:(data:unknown)=>T|undefined)=>{
      signal.throwIfAborted();
      const started=performance.now();
      let result:T | undefined;
      try {
        result=parse(await request(path,params,{signal}));
      } catch {
        // Never expose supplier payloads, titles or tokens in a job failure.
        signal.throwIfAborted();
      } finally {
        record?.(platform,selected,path,result?'success':'failed',performance.now()-started);
      }
      return result;
    };
    const first=selected==='justone';
    if (platform==='xiaohongshu') {
      const detail=await call(first?'/api/'+justOnePaths.xiaohongshu:tikHubCollection.noteDetail,
        first?{noteId:itemId}:{note_id:itemId},data=>noteDetail(data,itemId));
      if (detail?.signed) return detail.signed;
      if (!detail?.title) return;
      return call(first?justOneSearch.xiaohongshu:tikHubCollection.noteSearch,
        {keyword:detail.title,page:1},data=>noteLink(object(data),itemId));
    }
    if (platform==='douyin') {
      return call(first?'/api/'+justOnePaths.douyin:tikHubPaths.douyin,
        first?{videoId:itemId}:{aweme_id:itemId,need_anchor_info:'false'},data=>douyinLink(object(data),itemId));
    }
  };
}
