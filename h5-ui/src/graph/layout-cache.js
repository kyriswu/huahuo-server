import { matchingMoves, matchingPositions } from './topology.js';

// Non-authoritative numeric tags for aligning positions. A collision could
// only move a point. Real IDs, degrees and edges always come from the API.
function tag(id) {
  let a = 0, b = 0;
  for (let i = 0; i < id.length; i++) {
    const c = id.charCodeAt(i);
    a = Math.imul(a, 31) + c;
    b = Math.imul(b, 131) + c;
  }
  return (a >>> 0) * 2097152 + (b & 2097151);
}

export function restorePositions({ key, owner, ids }, row) {
  if (!key || row?.version !== 8 || !(row.xy instanceof Float32Array) || !row.xy.every(Number.isFinite)) return null;
  if (row.owner !== (owner ? tag(owner) : null)) return null;
  const moves = row.moves;
  if (moves !== undefined) {
    if (!(moves instanceof Map)) return null;
    for (const [i, point] of moves) {
      if (!Number.isInteger(i) || i < 0 || i * 2 >= row.xy.length ||
          !Array.isArray(point) || point.length !== 2 || !point.every(Number.isFinite)) return null;
    }
  }
  if (row.key === key && row.xy.length === ids.length * 2 &&
      row.levels instanceof Uint8Array && row.levels.length === ids.length &&
      row.levels.every(level=>level>=4 && level<=20)) {
    return { xy: row.xy, levels: row.levels, moves };
  }
  if (!owner || !(row.tags instanceof Float64Array) ||
      row.xy.length !== row.tags.length * 2) return null;
  // A large import needs a new layout. A handful of surviving anchors from
  // a much smaller graph would otherwise crowd the middle.
  if (row.tags.length < ids.length * .9) return null;
  const tags = Float64Array.from(ids, tag);
  const xy = matchingPositions(tags, row.tags, row.xy);
  return xy ? { xy, moves: matchingMoves(tags, row.tags, moves) } : null;
}

function database() {
  return new Promise((resolve,reject)=>{
    if(!globalThis.indexedDB){reject(new Error('INDEXED_DB_UNAVAILABLE'));return;}
    const request=globalThis.indexedDB.open('huahuo-graph-layout',1);
    request.onupgradeneeded=()=>request.result.createObjectStore('layout');
    request.onsuccess=()=>resolve(request.result);
    request.onerror=()=>reject(request.error);
  });
}
export async function loadLayout(topology) {
  if(!topology.key || topology.seed)return null;
  let db;
  try {
    db=await database();
    return await new Promise((resolve,reject)=>{
      const request=db.transaction('layout','readonly').objectStore('layout').get('current');
      request.onsuccess=()=>{
        resolve(restorePositions(topology,request.result));
      };
      request.onerror=()=>reject(request.error);
    });
  } catch {return null;}
  finally {db?.close();}
}
export function layoutRecord({ key, owner, ids, moves }, xy, levels) {
  return { version: 8, key, xy, levels, moves, owner: owner ? tag(owner) : null,
    tags: owner ? Float64Array.from(ids, tag) : null };
}
export async function saveLayout(topology,xy,levels) {
  const {key}=topology;
  if(!key)return;
  let db;
  try {
    db=await database();
    await new Promise((resolve,reject)=>{
      const tx=db.transaction('layout','readwrite');
      tx.objectStore('layout').put(layoutRecord(topology,xy,levels),'current');
      tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);
    });
  } catch {/* A cache miss falls back to worker layout. */}
  finally{db?.close();}
}
