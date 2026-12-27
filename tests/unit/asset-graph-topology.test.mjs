import {expect,it} from 'vitest';
import {encodeGraphTopology} from '../../src/modules/asset-graph/topology.js';
import {decodeTopology} from '../../shared-ui/asset-graph/topology.js';

it('encodes isolated IDs, canonical edges and both priority bits in the binary topology',()=>{
  const ids=[1,2,3].map(i=>'00000000-0000-4000-8000-'+String(i).padStart(12,'0'));
  const encoded=encodeGraphTopology(ids,[{sourceId:ids[1],targetId:ids[0],priority:3}]);
  const bytes=new Uint8Array(encoded).buffer;
  const actual=decodeTopology(bytes);
  expect(actual.ids).toEqual(ids);
  expect([...actual.ends]).toEqual([1,0]);
  expect([...actual.priorities]).toEqual([3]);
  expect(encoded.length).toBe(16+3*16+9);
});

it('serves compact topology through the authenticated route with optional gzip and no-store',async()=>{
  const {default:Fastify}=await import('fastify');
  const {gunzipSync}=await import('node:zlib');
  const {registerContentAssetRoutes}=await import('../../src/modules/content-assets/routes.js');
  const app=Fastify();
  const {failure}=await import('../../src/contracts/envelope.js');
  app.setErrorHandler((error,req,reply)=>reply.code(error.statusCode??500).send(failure(error.code??'ERROR',error.message,req.id)));
  const {vi}=await import('vitest');
  const ids=Array.from({length:3000},(_,i)=>'00000000-0000-4000-8000-'+String(i+1).padStart(12,'0'));
  const data=encodeGraphTopology(ids,[]);
  const assetGraphTopology=vi.fn(async()=>data);
  const rows=[{assetId:ids[0],title:'测试资产',kind:'creative',createdAt:'2026-12-20T00:00:00Z'}];
  const assetGraphAssets=vi.fn(async()=>rows);
  const graph={scope:'overview',nodes:rows,edges:[],hasMore:false,nextCursor:null,nodesTruncated:false,edgesTruncated:false};
  const assetGraph=vi.fn(async()=>graph);
  registerContentAssetRoutes(app,{assetGraphTopology,assetGraphAssets,assetGraph},{});
  const url='/api/v1/asset-graph?view=topology';
  const headers={'x-huahuo-user-id':'aaaaaaaa-0000-4000-8000-000000000001',
    'x-huahuo-session-id':'aaaaaaaa-0000-4000-8000-000000000002','x-huahuo-auth-method':'bearer'};
  try{
    expect((await app.inject({url})).statusCode).toBe(401);
    expect(assetGraphTopology).not.toHaveBeenCalled();
    const plain=await app.inject({url,headers});
    expect(plain.statusCode).toBe(200);
    expect(plain.headers['cache-control']).toBe('no-store');
    expect(plain.rawPayload.equals(data)).toBe(true);
    const compressed=await app.inject({url,headers:{...headers,'accept-encoding':'gzip, deflate'}});
    expect(compressed.headers['content-encoding']).toBe('gzip');
    expect(gunzipSync(compressed.rawPayload).equals(data)).toBe(true);
    expect(assetGraphTopology.mock.calls[0][0].userId).toBe(headers['x-huahuo-user-id']);
    const overview=await app.inject({url:'/api/v1/asset-graph',headers});
    expect(overview.statusCode).toBe(200);
    expect(overview.json().data).toEqual(graph);
    const metadata=await app.inject({url:'/api/v1/asset-graph?view=assets&ids='+ids[0],headers});
    expect(metadata.statusCode).toBe(200);
    expect(metadata.json().data).toEqual(rows);
    expect((await app.inject({url:url+'&cursor=x',headers})).statusCode).toBe(400);
  }finally{await app.close();}
});

it('decodes a bounded overview with isolated assets and counts independent of sampled links',()=>{
  const buffer = new ArrayBuffer(16+4*20+9);
  const header = new DataView(buffer);
  header.setUint32(0,0x48414732);
  header.setUint32(4,4,true);
  header.setUint32(8,1,true);
  header.setUint32(12,3,true);
  for(let i=0;i<4;i++) header.setUint8(31+i*16,i+1);
  new Uint32Array(buffer,80,4).set([2,2,2,0]);
  new Uint32Array(buffer,96,2).set([0,1]);
  header.setUint8(104,3);
  const graph=decodeTopology(buffer);
  expect(graph.ids).toHaveLength(4);
  expect(graph.totalEdges).toBe(3);
  expect([...graph.degrees]).toEqual([2,2,2,0]);
  expect([...graph.priorities]).toEqual([3]);
  header.setUint32(12,2,true);
  expect(()=>decodeTopology(buffer)).toThrow('INVALID_GRAPH');
});
