import { access, list, mapBilibili, object, string } from '../../integrations/platform-content/normalize.js';
import type { LinkTarget } from './types.js';

// Read only the platform's bootstrap JSON. Text in comments, related works
// and the requested URL itself must not count as proof of a match.
function pageState(html: string, name: '__INITIAL_STATE__' | '_ROUTER_DATA') {
  const start = new RegExp('<script\\b[^>]*>\\s*window\\.'+name+'\\s*=\\s*','i').exec(html);
  if (!start) return {};
  const offset = start.index + start[0].length;
  const end = html.indexOf('</script>',offset);
  if (end < 0) return {};
  const json = html.slice(offset,end).split(';(function',1)[0]!.trim().replace(/;$/u,'');
  // The mobile note renderer emits literal undefined for absent properties.
  // Normalize those values only. Never evaluate the surrounding script.
  return object(JSON.parse(json.replace(/(?<!\\)":undefined(?=[,}])/gu,'":null')));
}

function wechatArticle(url: URL, body: string) {
  const biz = /\bvar\s+biz\s*=\s*["']([\w+/=-]+)["']/u.exec(body)?.[1];
  const mid = /\bvar\s+mid\s*=\s*["']([1-9]\d*)["']/u.exec(body)?.[1];
  const idx = /\bvar\s+idx\s*=\s*["']([1-9]\d*)["']/u.exec(body)?.[1];
  if (!biz || !mid || !idx) return;
  const params = url.searchParams;
  if (url.pathname === '/s' && (params.get('__biz') !== biz || params.get('mid') !== mid || params.get('idx') !== idx)) return;
  const start = /<div\b[^>]*\sid=["']js_content["'][^>]*>/iu.exec(body);
  if (!start || /<mp-pay-preview\b|\sid=["']js_pay_preview["']/iu.test(body)) return;
  const offset = start.index + start[0].length;
  const end = body.indexOf('</div>',offset);
  if (end < 0) return;
  const content = body.slice(offset,end).replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/giu,'');
  if (!content.replace(/<[^>]*>|&nbsp;/gu,'').trim() && !/<img\b[^>]*\s(?:data-)?src=["']https:/iu.test(content)) return;
  return biz+'_'+mid+'_'+idx;
}

export function identifyPage(target: LinkTarget, url: URL, body: string): string | undefined {
  const last = url.pathname.replace(/\/$/u,'').split('/').at(-1);
  switch (target.platform) {
    case 'xiaohongshu': {
      const root = object(pageState(body,'__INITIAL_STATE__').noteData);
      const note = object(object(root.data).noteData);
      access(note);
      if (root.hasError || !last || note.noteId !== last || !/^[\da-f]{24}$/iu.test(last)) return;
      if (string(note.desc).trim() || list(note.imageList).length || Object.keys(object(note.video)).length) return last;
      return;
    }
    case 'douyin': {
      const loader = object(pageState(body,'_ROUTER_DATA').loaderData);
      const type = /\/video\//u.test(url.pathname) ? 'video' : 'note';
      const result = object(object(loader[type+'_(id)/page']).videoInfoRes);
      const item = object(list(result.item_list)[0]);
      access(item);
      if (!last || item.aweme_id !== last || !/^\d+$/u.test(last)) return;
      if (list(item.images).length || list(object(object(item.video).play_addr).url_list).length) return last;
      return;
    }
    case 'bilibili': {
      const video = object(pageState(body,'__INITIAL_STATE__').video);
      const view = object(video.viewInfo);
      const bvid = string(view.bvid), aid = String(view.aid);
      if (video.error || !/^BV[\da-zA-Z]+$/u.test(bvid) || (last !== bvid && last !== 'av'+aid)) return;
      const part = target.partId ?? '1';
      if ((url.searchParams.get('p') ?? '1') !== part || String(video.p ?? 1) !== part) return;
      // Reuse the ingestion checks for pay flags, state and the complete P → CID directory.
      const work = mapBilibili({videoData:view},bvid);
      if (!work.nodes[Number(part)-1]) return;
      return target.itemId === aid ? aid : bvid;
    }
    case 'wechat': return wechatArticle(url,body);
    // The known preview response only contains a JS shell. Its query id is
    // a share code, not the work's object_id. Fail closed until verified.
    case 'wechat_channels': return;
  }
}
