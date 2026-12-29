import type { AppConfig } from '../../config/config.js';
import { createJustOneRequest, createTikHubRequest } from '../../integrations/collection/http.js';
import { decimalId, requirePublic } from '../../integrations/collection/normalize.js';
import { justOneSearch, tikHubCollection, justOnePaths, tikHubPaths, type ProviderId, type RecordAccess } from '../../integrations/data-providers/catalog.js';
import { list, object, string } from '../../integrations/link-resolution/normalize.js';
import { canLookup } from './candidate.js';
import { accessPolicies } from '../data-providers/access.js';
import { isAllowedLink } from './probe.js';
import type { Lookup } from './types.js';

type Settings = Pick<AppConfig,'justOneApiToken'|'tikHubApiToken'|'externalLinkProviders'>;
type Row = Record<string,unknown>;

function noteLink(data: Row, id: string) {
  if (object(data.result).success === false) return;
  for (const row of list(data.items).map(object)) {
    const note = object(row.note ?? row.note_card);
    if ((row.model_type != null && row.model_type !== 'note') || (note.id ?? note.note_id) !== id ||
        [row.id,row.note_id,note.note_id].some(value => value != null && value !== id)) continue;
    requirePublic(row,note,object(note.video),object(note.video_info_v2));
    const token = string(note.xsec_token ?? row.xsec_token);
    if (!token || token.length > 2048 || /\s/u.test(token)) continue;
    const query = new URLSearchParams({xsec_token:token,xsec_source:'pc_search'});
    return 'https://www.xiaohongshu.com/discovery/item/'+id+'?'+query;
  }
}

function douyinLink(data: Row, id: string) {
  const work = object(data.aweme_detail);
  if (decimalId(work.aweme_id) !== id) return;
  requirePublic(work,object(work.status));
  const url = string(work.share_url) || string(object(work.share_info).share_url);
  if (isAllowedLink('douyin',url)) return url;
}

interface LinkAdapter {
  note(title:string, id:string, signal:AbortSignal): Promise<string | undefined>;
  douyin(id:string, signal:AbortSignal): Promise<string | undefined>;
}

function justOneAdapter(token:string, fetchImpl:typeof fetch):LinkAdapter {
  const request=createJustOneRequest(token,fetchImpl);
  return {
    async note(keyword,id,signal) {
      return noteLink(object(await request(justOneSearch.xiaohongshu,{keyword,page:1},{signal})),id);
    },
    async douyin(id,signal) {
      return douyinLink(object(await request('/api/'+justOnePaths.douyin,{videoId:id},{signal})),id);
    },
  };
}

function tikHubAdapter(token:string, fetchImpl:typeof fetch):LinkAdapter {
  const request=createTikHubRequest(token,fetchImpl);
  return {
    async note(keyword,id,signal) {
      return noteLink(object(await request(tikHubCollection.noteSearch,{keyword,page:1},{signal})),id);
    },
    async douyin(id,signal) {
      const data=await request(tikHubPaths.douyin,{aweme_id:id,need_anchor_info:'false'},{signal});
      return douyinLink(object(data),id);
    },
  };
}

// Capabilities are independent from import. In particular, DataXAPI has
// import credentials but no verified signed-note operation.
export function createLinkProvider(config: Settings, fetchImpl: typeof fetch = fetch, record?:RecordAccess): Lookup {
  const adapters: Partial<Record<ProviderId,Partial<LinkAdapter>>> = {};
  if (config.justOneApiToken) adapters.justone=justOneAdapter(config.justOneApiToken,fetchImpl);
  if (config.tikHubApiToken) adapters.tikhub=tikHubAdapter(config.tikHubApiToken,fetchImpl);
  return async (target,signal) => {
    signal.throwIfAborted();
    if (!canLookup(target) || !target.itemId) return;
    // The runtime configuration owns defaults. A missing snapshot must
    // never authorize a charge to a different provider.
    const selected = config.externalLinkProviders?.[target.platform];
    if (!selected || !accessPolicies[target.platform].providers.includes(selected)) return;
    const adapter = adapters[selected];
    if (!adapter) return;
    let url:string | undefined;
    const started=performance.now();
    try {
      if (target.platform === 'xiaohongshu' && target.title && adapter.note) {
        url=await adapter.note(target.title.trim(),target.itemId,signal);
      } else if (target.platform === 'douyin' && adapter.douyin) {
        url=await adapter.douyin(target.itemId,signal);
      } else return;
    } catch {
      // Never propagate a vendor response, share token, or URL to a queued job.
      signal.throwIfAborted();
    }
    record?.(target.platform,selected,url ? 'success' : 'failed',performance.now()-started);
    return url;
  };
}
