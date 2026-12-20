// The key is a hash of the authenticated topology, so a different account or a
// deleted asset cannot restore stale graph contents. Store only the coordinates
// and one display level per point. The server supplies current IDs and edges.
function database() {
  return new Promise((resolve,reject)=>{
    if(!globalThis.indexedDB){reject(new Error('INDEXED_DB_UNAVAILABLE'));return;}
    const request=globalThis.indexedDB.open('huahuo-graph-layout',1);
    request.onupgradeneeded=()=>request.result.createObjectStore('layout');
    request.onsuccess=()=>resolve(request.result);
    request.onerror=()=>reject(request.error);
  });
}
export async function loadLayout(key,count) {
  if(!key)return null;
  let db;
  try {
    db=await database();
    return await new Promise((resolve,reject)=>{
      const request=db.transaction('layout','readonly').objectStore('layout').get('current');
      request.onsuccess=()=>{
        const row=request.result;
        const valid = row?.key === key && row.xy instanceof Float32Array && row.xy.length === count * 2
          && row.levels instanceof Uint8Array && row.levels.length === count;
        resolve(valid ? row : null);
      };
      request.onerror=()=>reject(request.error);
    });
  } catch {return null;}
  finally {db?.close();}
}
export async function saveLayout(key,xy,levels) {
  if(!key)return;
  let db;
  try {
    db=await database();
    await new Promise((resolve,reject)=>{
      const tx=db.transaction('layout','readwrite');
      tx.objectStore('layout').put({key,xy,levels},'current');
      tx.oncomplete=resolve;tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);
    });
  } catch {/* A cache miss falls back to worker layout. */}
  finally{db?.close();}
}
