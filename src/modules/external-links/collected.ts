import { digest, seal, unseal } from '../../lib/crypto.js';
import type { Dependencies } from '../../plugins/dependencies.js';
import { signedNoteAddress } from './candidate.js';

// An unverified search result is disposable. Only the API can promote it into external_links.
const retentionSeconds=30*24*60*60;
export const collectedKey=(prefix:string,id:string)=>prefix+':links:xhs:'+digest(id);

export async function stageNote(cache:Dependencies['cache'],prefix:string,secret:string,id:string,token:string) {
  if (!cache || !secret || !/^[a-f0-9]{24}$/iu.test(id)) return;
  const key=collectedKey(prefix,id);
  try {
    const value=seal({token,until:Date.now()+retentionSeconds*1000},secret+':'+key);
    await cache.set(key,value,'EX',retentionSeconds);
  } catch { /* A failed handoff must not roll back the collection or trigger another paid search. */ }
}

export async function readCollectedNote(cache:Dependencies['cache'],prefix:string,secret:string|undefined,id:string) {
  if (!cache || !secret || !/^[a-f0-9]{24}$/iu.test(id)) return;
  const key=collectedKey(prefix,id);
  try {
    const value=await cache.get(key);
    if (!value || value.length>16384) return;
    const entry=unseal<{token:string;until:number}>(value,secret+':'+key);
    if (entry.until>Date.now()) return signedNoteAddress(id,entry.token);
  } catch { /* Key rotation, eviction or a malformed entry is a cache miss. */ }
}
