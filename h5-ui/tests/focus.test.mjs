import { expect, it, vi } from 'vitest';
import { appendFocusPage, reconcileFocus, supplementFocus } from '../../shared-ui/asset-graph/focus-pages.js';
import { focusPositions, focusArc } from '../../shared-ui/asset-graph/focus-art.js';
import { pathDistance } from '../../shared-ui/asset-graph/sphere.js';
import { createGraphSession } from '../../shared-ui/asset-graph/session.js';

const node = assetId => ({assetId, title:assetId});
const edge = (targetId,displayPriority=2) => ({sourceId:'a',targetId,displayPriority});
const first = {nodes:['a','b'].map(node), edges:[edge('b')], scope:'focus',
  relatedAssetCount:3, hasMore:true, nextCursor:'page2', edgesTruncated:true};
const second = {nodes:['a','c'].map(node), edges:[edge('c')], scope:'focus',
  hasMore:false, nextCursor:null, edgesTruncated:false};
const ids=['a','b','c','d'];
const full = {indexes:new Map(ids.map((id,i)=>[id,i])),topology:{
  ids, ends:new Uint32Array([1,0,0,2,3,0]), priorities:new Uint8Array([2,3,1]),
}};

it('关联图的实线起止于真实端点，命中路径跟随弧度',()=>{
  const p={x:11,y:31},q={x:180,y:98};
  const path=focusArc(p,q,2);
  expect(path.slice(0,2)).toEqual([11,31]);
  expect(path.slice(-2)).toEqual([180,98]);
  expect(pathDistance(path,path[28],path[29])).toBe(0);
  expect(pathDistance(path,95.5,64.5)).toBeGreaterThan(6);
  expect(focusPositions(33).slice(0,21)).toEqual(focusPositions(21));
});

it('没有全景时直接展示接口的关联页，允许缺少总数或总数与本页有差异', () => {
  const overview = { nodes: ids.map(node), edges: [edge('b')] };
  expect(reconcileFocus(second, 'a', overview)).toBe(second);
  const partial = { ...second, relatedAssetCount: 2 };
  expect(reconcileFocus(partial, 'a', overview)).toBe(partial);
  expect(reconcileFocus(second, 'a', null)).toBe(second);
});

it('首屏总数跨页保留，重叠资产去重，差额只按真实关系补查',async()=>{
  const merged=appendFocusPage(first,{...second,nodes:[...second.nodes,node('b')],edges:[...second.edges,edge('b')]});
  expect(merged.nodes.map(n=>n.assetId)).toEqual(['a','b','c']);
  expect(merged.edges).toHaveLength(2);
  const page=reconcileFocus(merged,'a',full);
  expect(page.extraIds).toEqual(['d']);
  const api={assets:vi.fn(async()=>[node('x'),node('d')])};
  const complete=await supplementFocus(api,page,'a',undefined);
  expect(api.assets).toHaveBeenCalledWith(['d'],undefined);
  expect(complete.relatedAssetCount).toBe(3);
  expect(complete.nodes.map(n=>n.assetId)).toEqual(ids);
  expect(complete.edges[2]).toEqual(edge('d',1));
  api.assets.mockResolvedValueOnce([]);
  const removed=await supplementFocus(api,page,'a',undefined);
  expect(removed.relatedAssetCount).toBe(2);
  expect(removed.nodes).toEqual(merged.nodes);
});

it('全景已过期时以本次详情总数为准，不拿旧关系凑数',()=>{
  const page={...first,relatedAssetCount:6,hasMore:false,nextCursor:null};
  expect(reconcileFocus(page,'a',full)).toBe(page);
  expect(reconcileFocus(first,'a',full)).toBe(first);
});

it('合并后只查缺失的标题，批量上限为 100', async()=>{
  const extraIds=Array.from({length:105},(_,i)=>'x'+i);
  const api={assets:vi.fn(async ids=>ids.map(node))};
  const page=await supplementFocus(api,{...second,extraIds},'a');
  expect(api.assets.mock.calls[0][0]).toHaveLength(100);
  expect(page.extraIds).toEqual(extraIds.slice(100));
  expect(page.relatedAssetCount).toBe(106);
});

it('未展开时只查首屏，展开后串行加载，离开后忽略迟到的响应',async()=>{
  const home={nodes:ids.map(node),edges:[],scope:'overview'};
  const late=Promise.withResolvers();
  const api={load:vi.fn().mockResolvedValueOnce(home).mockResolvedValueOnce(first).mockReturnValueOnce(late.promise)};
  const ui={snapshot:vi.fn(),present:vi.fn(),busy:vi.fn()};
  const session=createGraphSession(api,{},ui);
  await session.refresh();
  await session.focus('a');
  expect(api.load).toHaveBeenCalledTimes(2);
  const pending=session.more();
  await session.more();
  expect(api.load).toHaveBeenCalledTimes(3);
  expect(api.load.mock.lastCall[0].cursor).toBe('page2');
  await session.back();
  expect(api.load.mock.lastCall[0].signal.aborted).toBe(true);
  late.resolve(second);
  await pending;
  expect(ui.present.mock.calls.map(([page])=>page)).toEqual([home,first]);
});
