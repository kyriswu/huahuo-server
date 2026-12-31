import { LinkError } from '../../lib/link-extraction/index.js';
import { access, object, string } from './normalize.js';

type Row = Record<string,unknown>;
const marked = (v:unknown) => v===true || v===1 || v==='1' || v==='true';
export const clear = (v:unknown) => v===false || v===0 || v==='0';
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


// Both public discovery and original-link lookup must reject restricted wrappers.
export class InvalidEnvelope extends Error {}

function checkEnvelope(data:Row) {
  requirePublic(data);
  if (Object.keys(object(data.filter_detail)).length || data.ok===false || data.success===false ||
      (data.code!=null && data.code!==0 && data.code!==200) ||
      (data.status_code!=null && data.status_code!==0 && data.status_code!=='0')) throw new InvalidEnvelope();
}

export function publicData(provider:'justone'|'tikhub',body:Row) {
  if (body.filter_detail!=null || body.code!==(provider==='justone'?0:200)) throw new InvalidEnvelope();
  let value=body.data;
  const wrapper=object(value);
  if (provider==='tikhub' && 'data' in wrapper) {
    checkEnvelope(wrapper);
    value=wrapper.data;
  }
  if (value==null) throw new InvalidEnvelope();
  checkEnvelope(object(value));
  return value;
}
