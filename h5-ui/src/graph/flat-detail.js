import { adjacency } from './layout-core.js';

// 大图的球面快照只带一部分边。补全时按资产 ID 对齐，不能把另一个账号或
// 另一次刷新后的边套到当前的点上。只为 2D 建一份邻接表。
export function alignedFlatEnds(topology, full) {
  const { ids, degrees, totalEdges, owner } = topology;
  if (!full || full.owner !== owner || full.ids.length !== ids.length ||
      full.ends.length !== 2 * totalEdges) return null;
  const index = new Map(ids.map((id,i) => [id,i]));
  const remap = full.ids.map(id => index.get(id));
  if (remap.includes(undefined)) return null;
  const ends = Uint32Array.from(full.ends, id => remap[id]);
  const counts = new Uint32Array(ids.length);
  const seen = new Set();
  const key = (a,b) => Math.min(a,b)*ids.length + Math.max(a,b);
  for (let i=0;i<ends.length;i+=2) {
    const a=ends[i], b=ends[i+1];
    counts[a]++;
    counts[b]++;
    seen.add(key(a,b));
  }
  if (seen.size !== totalEdges || degrees.some((d,i) => counts[i] !== d)) return null;
  for (let i=0;i<topology.ends.length;i+=2) {
    if (!seen.has(key(topology.ends[i],topology.ends[i+1]))) return null;
  }
  return ends;
}

// 按“离已选点有多远”依次补点，略微优先关联多的资产。只排一次，缩放与平移
// 均不更换代表点。按坐标排序并用区间最大值挑选，避免对每个新点再扫一遍全图。
function representatives(xy, degrees, limit) {
  const n = degrees.length;
  const order = Uint32Array.from(degrees, (_,i) => i);
  order.sort((a,b) => xy[a*2]-xy[b*2] || a-b);
  const weight = Float64Array.from(degrees, d => (.76+.46*d/(d+6)+.30*d/(d+20))**2);
  const score = new Float64Array(n).fill(Infinity);
  const tree = new Uint32Array(2*n);
  function winner(i) {
    const a=tree[2*i], b=tree[2*i+1];
    return score[a]>score[b] || (score[a]===score[b] && degrees[order[a]]>degrees[order[b]]) ? a : b;
  }
  for (let i=0;i<n;i++) tree[n+i]=i;
  for (let i=n-1;i>0;i--) tree[i]=winner(i);
  function update(i,value) {
    score[i]=value;
    for (let p=(n+i)>>1;p;p>>=1) tree[p]=winner(p);
  }
  const result = new Uint32Array(n);
  for (let rank=0;rank<limit;rank++) {
    const k=tree[1], id=order[k];
    const x=xy[2*id], y=xy[2*id+1];
    const reach=Math.sqrt(score[k])/.76;
    result[rank]=id;
    update(k,-1);
    if (reach===0) continue;
    for (let direction=-1;direction<=1;direction+=2) {
      for (let i=k+direction;i>=0 && i<n;i+=direction) {
        const j=order[i], dx=xy[2*j]-x;
        if (Math.abs(dx)>reach) break;
        if (score[i]<=0) continue;
        const dy=xy[2*j+1]-y;
        const value=(dx*dx+dy*dy)*weight[j];
        if (value<score[i]) update(i,value);
      }
    }
  }
  // 最后一层按稳定的顺序渐显，避免从画面一侧扫到另一侧。
  const rest=order.filter((_,i)=>score[i]>=0);
  rest.sort((a,b)=>(Math.imul(a,0x9e3779b1)>>>0)-(Math.imul(b,0x9e3779b1)>>>0));
  result.set(rest,limit);
  return result;
}

export function detailOpacity(start, zoomStops) {
  if (start<0) return 1;
  const t=Math.min(1,Math.max(0,(zoomStops-start)/.16));
  return t*t*(3-2*t);
}

export function flatDetail(xy,ends,fullDegrees) {
  const n=xy.length/2, m=ends.length/2;
  const {offsets,links}=adjacency(n,ends);
  const degrees=fullDegrees ?? Uint32Array.from({length:n},(_,i)=>offsets[i+1]-offsets[i]);
  // 1、2、4、8 倍。较小的图不必等到最后一层才能看到所有点。
  const budgets=[[Math.min(n,1200),180],[Math.min(n,3000),450],[Math.min(n,7200),1400],[n,m]];
  const order=representatives(xy,degrees,Math.min(n,7200));
  const rank=new Uint32Array(n);
  order.forEach((id,i)=>{rank[id]=i;});
  const pointStart=new Float32Array(n), edgeStart=new Float32Array(m);
  const lengths=new Float64Array(m);
  const edges=Uint32Array.from({length:m},(_,i)=>{
    const a=ends[2*i]*2,b=ends[2*i+1]*2;
    lengths[i]=(xy[a]-xy[b])**2+(xy[a+1]-xy[b+1])**2;
    return i;
  });
  edges.sort((a,b)=>lengths[a]-lengths[b]);
  const used=new Uint32Array(n), included=new Uint8Array(m);
  const edgesForDraw=new Uint32Array(m);
  let points=0, lines=0;
  for (let level=0;level<budgets.length;level++) {
    const [target,cap]=budgets[level];
    for (let i=points;i<target;i++) pointStart[order[i]]=level ? level-1+.76*(i-points)/(target-points) : -1;
    points=target;
    const before=lines;
    for (const limit of [level+2,Infinity]) {
      for (const e of edges) {
        if (lines>=cap) break;
        if (included[e]) continue;
        const a=ends[2*e], b=ends[2*e+1];
        if (rank[a]>=target || rank[b]>=target || used[a]>=limit || used[b]>=limit) continue;
        included[e]=1;
        used[a]++;
        used[b]++;
        edgesForDraw[lines++]=e;
      }
    }
    for (let j=before;j<lines;j++) {
      const e=edgesForDraw[j], t=(j-before+1)/(lines-before);
      const start=level ? level-1+(level===3 ? .80*Math.log1p(6*t)/Math.log(7) : .81*t) : -1;
      edgeStart[e]=Math.max(start,pointStart[ends[2*e]],pointStart[ends[2*e+1]]);
    }
  }
  edgesForDraw.sort((a,b)=>edgeStart[a]-edgeStart[b]);
  return {pointStart,edgeStart,edgesForDraw,offsets,links};
}
