const hex = Array.from({length:256},(_, i) => i.toString(16).padStart(2,'0'));
export const topologyMaxBytes = 16 + 50_000 * 20 + 300_000 * 9;

export function decodeTopology(buffer) {
  if (buffer.byteLength < 16 || buffer.byteLength > topologyMaxBytes) throw new Error('INVALID_GRAPH');
  const header = new DataView(buffer);
  const sphere = header.getUint32(0,false) === 0x48414732;
  if (!sphere && header.getUint32(0, false) !== 0x48414731) throw new Error('INVALID_GRAPH');
  const count = header.getUint32(4,true), edges = header.getUint32(8,true);
  const start = 16 + count * (sphere ? 20 : 16);
  if (count > 50_000 || edges > 300_000 || buffer.byteLength !== start + edges * 9) throw new Error('INVALID_GRAPH');
  const bytes = new Uint8Array(buffer,16,count*16);
  const ids = new Array(count);
  for (let i=0;i<count;i++) {
    let value='';
    for (let j=0;j<16;j++) {
      if (j===4 || j===6 || j===8 || j===10) value+='-';
      value+=hex[bytes[i*16+j]];
    }
    ids[i]=value;
  }
  if (new Set(ids).size !== count) throw new Error('INVALID_GRAPH');
  const ends = new Uint32Array(buffer,start,edges*2);
  const priorities = new Uint8Array(buffer,start+edges*8,edges);
  for (let i=0;i<edges;i++) {
    if (ends[i*2]>=count || ends[i*2+1]>=count || ends[i*2]===ends[i*2+1] || priorities[i]<1 || priorities[i]>3)
      throw new Error('INVALID_GRAPH');
  }
  if (!sphere) return {ids,ends,priorities};
  const degrees = new Uint32Array(buffer,16+count*16,count);
  const totalEdges = header.getUint32(12,true);
  if (totalEdges < edges || degrees.some(d => d >= count) ||
      degrees.reduce((sum,d) => sum+d,0) !== 2*totalEdges) throw new Error('INVALID_GRAPH');
  return {ids,ends,priorities,degrees,totalEdges};
}

export function matchingPositions(ids, oldIds, xy) {
  const indexes = new Map();
  oldIds.forEach((id, i) => indexes.set(id, i));
  let seed;
  ids.forEach((id, i) => {
    const before = indexes.get(id);
    if (before === undefined) return;
    seed ??= new Float32Array(ids.length * 2).fill(NaN);
    seed[i * 2] = xy[before * 2];
    seed[i * 2 + 1] = xy[before * 2 + 1];
  });
  return seed;
}

// 手动移动使用显示坐标。增删资产时按身份对齐，不能把原下标的移动套到另一份资产上。
export function matchingMoves(ids, oldIds, moves) {
  if (!moves?.size) return undefined;
  const byId = new Map();
  for (const [i, point] of moves) byId.set(oldIds[i], point);
  const result = new Map();
  ids.forEach((id, i) => {
    if (byId.has(id)) result.set(i, byId.get(id));
  });
  return result;
}

export function reuseGraphLayout(topology, previous) {
  if (!previous?.layout?.xy || topology.owner !== previous.owner) return;
  if (topology.key && topology.key === previous.key) {
    topology.layout = previous.layout;
    topology.moves = previous.moves;
    return;
  }
  const seed = matchingPositions(topology.ids, previous.ids, previous.layout.xy);
  if (seed) {
    topology.seed = seed;
    topology.moves = matchingMoves(topology.ids, previous.ids, previous.moves);
  }
}

// Used by the public component with host-provided data.
export function compactGraph(page) {
  if (page.nodes.length>50_000 || page.edges.length>300_000) throw new Error('INVALID_GRAPH');
  const ids=page.nodes.map(node=>node.assetId);
  const indexes=new Map(ids.map((id,i)=>[id,i]));
  const pairs=new Map(),evidence=new Map();
  for (const edge of page.edges) {
    const a=indexes.get(edge.sourceId), b=indexes.get(edge.targetId);
    if (a===undefined || b===undefined || a===b) continue;
    const low=Math.min(a,b), high=Math.max(a,b), key=low*ids.length+high;
    pairs.set(key,(pairs.get(key)??0)|(edge.displayPriority??2));
    if(edge.evidence?.trim())evidence.set(key,edge.evidence.trim());
  }
  const ends=new Uint32Array(pairs.size*2), priorities=new Uint8Array(pairs.size);
  let index=0;
  for (const [key,priority] of pairs) {
    ends[index*2]=Math.floor(key/ids.length);ends[index*2+1]=key%ids.length;
    priorities[index++]=priority;
  }
  return {ids,ends,priorities,evidence};
}

// 二进制全景优先复用已有摘要。旧版 WebView 没有摘要时仍逐项核对。
export function sameGraph(a,b) {
  if (!a || !b || a.owner!==b.owner) return false;
  if (a.key && b.key) return a.key===b.key;
  return a.totalEdges===b.totalEdges && ['ids','ends','priorities','degrees'].every(key=>{
    const x=a[key], y=b[key];
    return x===y || (x && y && x.length===y.length && x.every((value,i)=>value===y[i]));
  });
}
