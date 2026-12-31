import { access, list, mapBilibili, mapDouyin, object, partSources, string } from '../link-resolution/normalize.js';
import { LinkError, mediaUrl, type LinkMediaSource } from '../../lib/link-extraction/index.js';
import { WorldProviderError, type Card, type WorldCandidate, type WorldMaterial } from './types.js';

type Row = Record<string, unknown>;
const marked = (v:unknown) => v===true || v===1 || v==='1' || v==='true';
const clear = (v:unknown) => v===false || v===0 || v==='0';
export const decimalId = (v:unknown) => /^[1-9]\d{0,19}$/u.test(String(v)) &&
  (typeof v==='string' || Number.isSafeInteger(v)) ? String(v) : '';

export function requirePublic(...rows:Row[]) {
  for (const row of rows) {
    access(row);
    if (['is_paid','is_pay','is_paywall','is_charge_video','is_private','is_prohibited','is_delete',
      'is_preview','is_partial','is_preview_play','is_ad','self_see','part_see','in_reviewing','video_hide_search',
      'pay','ugc_pay','ugc_pay_preview','arc_pay','is_pay_season']
      .some(k=>marked(row[k])) || (row.private_status!=null && !clear(row.private_status))) {
      throw new LinkError('LINK_ACCESS_UNKNOWN');
    }
  }
}

export function requireWork(ok:unknown):asserts ok {
  if (!ok) throw new WorldProviderError('WORLD_WORK_INVALID',true);
}

function published(value:unknown) {
  const time = Number(value);
  const ms = time < 100_000_000_000 ? time*1000 : time;
  return Number.isSafeInteger(ms) && ms>0 ? ms : 0;
}

// Keep expiring addresses out of the material, manifests and Manticore.
function cover(value:unknown) {
  const url = URL.parse(string(value));
  return url && url.protocol==='https:' && !url.port && !url.username && !url.password && !url.search &&
    !url.hash && url.href.length<=2048 ? url.href : '';
}

function alternatives(groups: LinkMediaSource[]) {
  const urls = groups.flatMap(group=>group.urls.slice(0,2)).map(url=>url.replace(/^http:/iu,'https:'));
  return [...new Set(urls)].slice(0,4);
}

function tags(values:unknown[]) {
  return [...new Set(values.map(v=>string(v).trim()).filter(v=>v && v.length<=256))].slice(0,64);
}

export function douyinVideo(work:Row, id:string):WorldCandidate | undefined {
  const status = object(work.status);
  requirePublic(work,status);
  if (!clear(status.is_private) || !clear(status.is_delete)) return;
  const parsed = mapDouyin({aweme_detail:{...work,aweme_id:decimalId(work.aweme_id)}},id);
  const node = parsed.nodes[0];
  if (node?.kind!=='media' || !node.sources?.length) return;
  const material:WorldMaterial = {
    title:parsed.title,description:string(work.desc),author:string(object(work.author).nickname),
    topics:tags(list(work.cha_list).map(c=>object(c).cha_name)),
    coverUrl:cover(list(object(object(work.video).cover).url_list)[0]),
    mediaKind:'video',publishedMs:published(work.create_time),accessMode:'public',parts:[],
  };
  return {material,media:[{id:'0',urls:alternatives(node.sources)}]};
}

function noteStreams(note:Row) {
  const video = object(note.video);
  const streams = object(object(object(note.video_info_v2 ?? video).media).stream);
  const variants = [...list(streams.h264),...list(streams.h265)].map(object).filter(v=>
    (!v.format || string(v.format).toLowerCase()==='mp4') && v.audio_duration!==0 &&
    (!v.audio_codec || string(v.audio_codec).toLowerCase()==='aac'));
  const groups = variants.map(v=>[v.master_url,...list(v.backup_urls)]);
  groups.push([video.url,...list(video.url_info_list).map(i=>object(i).url)]);
  return alternatives(groups.map(values=>({urls:values.map(mediaUrl).filter((s):s is string=>!!s)})));
}

// Some search and detail envelopes put the ID only on the wrapper.
export function noteId(note:Row,row:Row) {
  const nested=note.id ?? note.note_id;
  if (nested==null && note.type!=='normal' && note.type!=='video') return;
  const id=string(nested ?? row.id ?? row.note_id);
  if (/^[a-f0-9]{24}$/iu.test(id) && [row.id,row.note_id,note.note_id].every(value=>value==null || value===id)) return id;
}

export function noteToken(note:Row, row:Row, id:string) {
  if (noteId(note,row)!==id) return;
  if (note.xsec_token && row.xsec_token && note.xsec_token!==row.xsec_token) return;
  const token=string(note.xsec_token ?? row.xsec_token);
  if (token && token.length<=2048 && !/[\p{Cc}\p{Surrogate}\s]/u.test(token)) return token;
}

export function noteCard(row:Row,tokens?:Map<string,string>):Card|undefined {
  const note = object(row.note ?? row.note_card);
  const id=noteId(note,row);
  if (!id || (row.model_type!=null && row.model_type!=='note') ||
      (note.type!=='normal' && note.type!=='video')) return;
  requirePublic(row,object(note.video),object(note.video_info_v2));
  const candidate = noteCandidate(note,false);
  const token=noteToken(note,row,id);
  if (token && !tokens?.has(id)) tokens?.set(id,token);
  return {platformItemId:id,sourceUrl:'https://www.xiaohongshu.com/explore/'+id,...(candidate && {candidate})};
}

/** Only complete detail responses may supply a note body. Search descriptions are previews. */
export function noteCandidate(note:Row, detail:boolean):WorldCandidate | undefined {
  requirePublic(note,object(note.video),object(note.video_info_v2));
  const isVideo = note.type==='video';
  if (!isVideo && (!detail || note.type!=='normal')) return;
  const urls = isVideo ? noteStreams(note) : [];
  if (isVideo && !detail && !urls.length) return;
  const images = list(note.images_list ?? note.image_list);
  const image = object(images[0]);
  // Missing captions are valid on image-only notes. A malformed text field
  // must not become a successful metadata-only lookup that will never retry.
  const imageOnly = note.desc==null && images.some(entry=>{
    const {url,original,url_default,file_id} = object(entry);
    return [url,original,url_default,file_id].some(value=>string(value).trim());
  });
  if (!isVideo && typeof note.desc!=='string' && !imageOnly) {
    throw new WorldProviderError('WORLD_PROVIDER_RESPONSE_INVALID');
  }
  const body = string(note.desc), user = object(note.user);
  const material:WorldMaterial = {
    title:string(note.title), description:isVideo ? body : '', author:string(user.nickname ?? user.nick_name),
    coverUrl:cover(image.url ?? image.original ?? image.url_default),
    topics:tags(list(note.tag_list).map(t=>object(t).name)),
    mediaKind:isVideo?'video':'article', publishedMs:published(note.timestamp ?? note.time ?? note.create_time),
    accessMode:'public',parts:!isVideo && body.trim() ? [{part:'body',origin:'platform',text:body}] : [],
  };
  if (!material.title.trim() && !body.trim()) {
    if (!detail) return;
    material.title = '小红书笔记';
  }
  return {material,media:isVideo?[{id:'0',urls}]:[]};
}

export function noteDetail(value:unknown, id:string, tokens?:Map<string,string>) {
  // App responses can group notes in note_list. Never take the first recommended note.
  const rows = Array.isArray(value) ? value : [value];
  for (const container of rows.map(object)) {
    requirePublic(container);
    const notes = container.note_list ?? container.items ?? [container];
    for (const item of list(notes).map(object)) {
      const note = object(item.note ?? item.note_card ?? item);
      if ((note.id ?? note.note_id ?? item.id ?? item.note_id)!==id) continue;
      requirePublic(item);
      requireWork(noteId(note,item)===id);
      const result = noteCandidate(note,true);
      requireWork(result);
      const token=noteToken(note,item,id);
      if (token) tokens?.set(id,token);
      return result;
    }
  }
  throw new WorldProviderError('WORLD_WORK_INVALID',true);
}

interface BiliWork { bvid:string; aid?:string }

// Wrappers and individual streams can repeat identity and access flags.
// Check them before discarding that context and passing URLs to the downloader.
function checkBiliRow(row:Row, expected:BiliWork & {cid?:string}) {
  requirePublic(row,object(row.rights));
  requireWork((row.bvid==null || row.bvid===expected.bvid) &&
    (expected.aid===undefined || row.aid==null || decimalId(row.aid)===expected.aid) &&
    (expected.cid===undefined || row.cid==null || decimalId(row.cid)===expected.cid));
}

/** Resolve the archive itself, not the recommendations included alongside it. */
export function biliManifest(data:Row, id:string) {
  const archive = object(data.arc ?? data.View ?? data.videoData ?? data);
  const bvid = string(archive.bvid);
  const aid = archive.aid==null ? undefined : decimalId(archive.aid);
  requireWork(aid!=='' && /^BV[a-zA-Z0-9]+$/u.test(bvid) && (id.startsWith('BV') ? bvid===id : aid===id));
  checkBiliRow(data,{bvid,aid});
  requirePublic(archive,object(archive.rights),object(archive.ugc_season),object(data.ugc_season));
  const pages = list(archive.pages ?? data.pages).map(object).map(row=>{
    const part = typeof row.page==='object' ? object(row.page) : row;
    if (row!==part) checkBiliRow(row,{bvid,aid,cid:decimalId(part.cid)});
    checkBiliRow(part,{bvid,aid});
    return part;
  });
  requireWork(pages.length>0 && pages.length<=64);
  const view = {...archive,pages,videos:archive.videos ?? pages.length};
  const parsed = mapBilibili({videoData:view},bvid);
  const cids = parsed.nodes.map(n=>n.id);
  if (cids.length===1) {
    for (const row of [data,archive]) checkBiliRow(row,{bvid,aid,cid:cids[0]});
  }
  const material:WorldMaterial = {
    title:parsed.title, description:string(archive.desc),author:string(object(archive.owner).name),
    coverUrl:cover(archive.pic),topics:[],mediaKind:'video',publishedMs:published(archive.pubdate),
    accessMode:'public',parts:[],
  };
  return {material,bvid,cids,declaredParts:archive.videos==null ? undefined : cids.length};
}

export function biliPlayback(data:Row, expected:BiliWork & {cid:string; requireCidFilename?:boolean}) {
  const dash = object(data.dash);
  checkBiliRow(data,expected);
  checkBiliRow(dash,expected);
  for (const track of list(dash.audio)) checkBiliRow(object(track),expected);
  for (const segment of list(data.durl)) checkBiliRow(object(segment),expected);
  const {sources} = partSources(data,expected.bvid,expected.cid);
  // The URL-based endpoint does not take a part ID. Bind the filename before
  // limiting alternatives, ignoring numbers in directories, quality IDs and query strings.
  const urls = alternatives(expected.requireCidFilename ? sources.map(group=>({
    urls:group.urls.filter(href=>/\/(\d+)[._-][^/]*$/u.exec(new URL(href).pathname)?.[1]===expected.cid),
  })) : sources);
  if (!urls.length) throw new WorldProviderError('WORLD_PLAYBACK_UNAVAILABLE');
  return urls;
}

export function douyinCard(row:Row):Card|undefined {
  requirePublic(row);
  const container = object(row.data);
  const work = object(container.aweme_info);
  const id = decimalId(work.aweme_id);
  if (row.type!==1 || !id || work.aweme_type!==0) return;
  requirePublic(container);
  const candidate = douyinVideo(work,id);
  return {platformItemId:id,sourceUrl:'https://www.douyin.com/video/'+id,...(candidate && {candidate})};
}
