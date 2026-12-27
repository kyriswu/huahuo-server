import { makeDemo } from './demo.js';
import { buildGraph } from '../../../shared-ui/asset-graph/model.js';

const { Response } = globalThis;
const kinds = ['creative', 'file', 'audio', 'image', 'link'];
const examples = ['访谈笔记', '访谈提纲.pdf'];

// 整个模拟会话只存在这一页。概览、关联和模拟 App 共用一份可编辑数据。
export function createMockFixture(mode) {
  const groupedCount = new Map([
    ['dense-1000', 1000], ['regular', 1500], ['dense-2000', 2000], ['medium', 3000], ['dense-5000', 5000],
  ]).get(mode);
  if (mode === 'scale' || mode === 'scale-cold' || groupedCount) {
    const count = groupedCount ?? 50_000;
    const nodes=Array.from({length:count},(_,i)=>({title:'资产 '+String(i+1).padStart(5,'0'),excerpt:'本地容量模拟'}));
    if (mode === 'medium') {
      nodes[2757].title = '半程马拉松训练计划与每周恢复安排，结合最近三个月的跑步记录和心率变化，复盘长距离慢跑、节奏跑与间歇训练后的身体感受，记录睡眠时长、晨起静息心率和小腿疲劳程度，并据此调整下一阶段的训练节奏、补给时间以及周末的休息安排。';
    }
    const assets=new Map(nodes.map((node,i)=>{
      const assetId=(mode==='scale-cold'?'10000000':'00000000')+'-0000-4000-8000-'+String(i+1).padStart(12,'0');
      return [assetId,{assetId,title:node.title,kind:'creative',createdAt:new Date(Date.UTC(2026,11,1)+i*1000).toISOString(),index:i}];
    }));
    const neighbors=nodes.map(()=>[]);
    function connect(i,j){
      neighbors[i].push(j);
      neighbors[j].push(i);
    }
    if (groupedCount) {
      // Vary component sizes and degrees, including solitary nodes.
      for(let start=0;start<count;){
        const size=Math.min(count-start,1+((start*13+23)%41));
        for(let i=1;i<size;i++){
          connect(start+i,start);
          if(i>1&&i%3!==0)connect(start+i,start+i-1);
        }
        start+=size;
      }
    }else{
      for(let i=0;i<count;i++)for(let d=1;d<=6;d++)connect(i,(i+d*197)%count);
    }
    return {assets,neighbors,notes:nodes,scale:true};
  }
  const { nodes, neighbors } = buildGraph(makeDemo());
  const sizes = new Map([['empty', 0], ['sample', 2], ['small', 40], ['sparse', 201]]);
  const count = sizes.get(mode) ?? nodes.length;
  const prefix = mode === 'sparse' ? '20000000' : '00000000';
  const assets = new Map();
  for (let i = 0; i < count; i++) {
    const assetId = prefix + '-0000-4000-8000-' + String(i + 1).padStart(12, '0');
    const title = examples[i] ?? nodes[i].title;
    const kind = kinds[i % kinds.length];
    const date = i === 0 ? Date.UTC(2026, 11, 1, 9) : Date.UTC(2026, 11, 2, 8 + i);
    const createdAt = new Date(date).toISOString().replace('.000Z', 'Z');
    assets.set(assetId, { assetId, title, kind, createdAt, index: i });
  }
  if (mode === 'sparse') {
    // 和设计稿使用同一组 201 个节点、40 条关联，坐标由正式布局生成。
    const links = Array.from({ length: count }, () => []);
    const pairs = [
      [0, 1], [1, 2], [0, 2], [0, 3], [0, 4], [3, 5], [2, 6],
      [7, 8], [7, 9], [7, 10], [7, 11], [7, 12], [12, 14], [9, 13], [8, 10],
      [15, 16], [15, 17], [15, 18], [15, 19], [15, 20], [16, 21], [17, 22], [18, 22], [19, 20],
      [23, 24], [23, 25], [23, 26], [24, 25], [23, 27], [27, 28],
      [29, 30], [29, 31], [29, 32], [30, 33],
      [34, 35], [36, 37], [38, 39], [40, 41], [42, 43], [44, 45],
    ];
    // 将有关联的资产分散在两页里，覆盖从局部图切换到全景的过程。
    for (const [left, right] of pairs) {
      const a = left * 4, b = right * 4;
      links[a].push(b);
      links[b].push(a);
    }
    return { assets, neighbors: links, notes: nodes, scale: true };
  }
  // 「访谈笔记」有两页直接关联。第 8 个节点仍是独立资产。
  for (let i = 8; i < 28; i++) {
    neighbors[0].push(i);
    neighbors[i].push(0);
  }
  return { assets, neighbors, notes: nodes };
}

export function failure(status, code) {
  return Response.json({ success: false, error: { code } }, { status });
}

export function graphPage({ assets, neighbors, scale }, params) {
  const focusId = params.get('focusAssetId');
  const focus = assets.get(focusId);
  if (focusId !== null && !focus) return failure(404, 'CONTENT_ASSET_NOT_FOUND');

  const scope = focus ? 'focus' : 'overview';
  const all = Array.from(assets.values());
  const list = focus ? all.filter(a => neighbors[focus.index].includes(a.index)) : all;
  const limit = focus ? 20 : 100;
  // 保留特殊字符，检验 H5 是否只对游标编码一次。
  const cursor = offset => (focusId ?? scope) + '+/' + offset + '=';
  let offset = 0;
  if (params.has('cursor')) {
    offset = list.findIndex((_, i) => cursor(i) === params.get('cursor'));
    if (offset < 0) return failure(400, 'INVALID_PARAMS');
  }
  const page = list.slice(offset, offset + limit);
  if (focus) page.unshift(focus);
  const hasMore = offset + limit < list.length;
  const edges = [];
  for (const source of page) {
    for (const target of page) {
      if (source.assetId >= target.assetId || (focus && source !== focus && target !== focus)) continue;
      if (neighbors[source.index].includes(target.index)) {
        edges.push({ sourceId: source.assetId, targetId: target.assetId, ...(scale?{displayPriority:(source.index+target.index)%7===0?1:2}:{}) });
      }
    }
  }
  return Response.json({ success: true, data: {
    scope, nodes: page.map(({ assetId, title, kind, createdAt }) => ({ assetId, title, kind, createdAt })),
    ...(focus && !offset ? {relatedAssetCount:list.length} : {}),
    edges: edges.slice(0, 200), hasMore, nextCursor: hasMore ? cursor(offset + limit) : null,
    nodesTruncated: hasMore, edgesTruncated: edges.length > 200,
  } });
}

export function mockTopology({assets,neighbors,scale}) {
  const nodes=[...assets.values()],indexes=new Map(nodes.map((node,i)=>[node.index,i]));
  const pairs=[];
  for(const [a,node] of nodes.entries())for(const neighbor of neighbors[node.index]){
    const b=indexes.get(neighbor);
    if(b!==undefined&&a<b)pairs.push([a,b]);
  }
  const start=16+nodes.length*16,buffer=new ArrayBuffer(start+pairs.length*9),view=new DataView(buffer);
  view.setUint32(0,0x48414731);view.setUint32(4,nodes.length,true);view.setUint32(8,pairs.length,true);
  const bytes=new Uint8Array(buffer);
  for(const [i,node] of nodes.entries()){
    const id=node.assetId.replaceAll('-','');
    for(let j=0;j<16;j++)bytes[16+i*16+j]=parseInt(id.slice(j*2,j*2+2),16);
  }
  for(const [i,[a,b]] of pairs.entries()){
    view.setUint32(start+i*8,a,true);view.setUint32(start+i*8+4,b,true);
    bytes[start+pairs.length*8+i]=scale&&(nodes[a].index+nodes[b].index)%7===0?1:2;
  }
  return new Response(buffer,{headers:{'Content-Type':'application/octet-stream'}});
}

export function mockGraphAssets({assets},params){
  const ids=params.get('ids'),q=params.get('q')?.toLowerCase();
  const rows=ids?ids.split(',').map(id=>assets.get(id)).filter(Boolean):
    [...assets.values()].filter(node=>node.title.toLowerCase().includes(q??'')).slice(0,30);
  return Response.json({success:true,data:rows.map(({assetId,title,kind,createdAt})=>({assetId,title,kind,createdAt}))});
}
