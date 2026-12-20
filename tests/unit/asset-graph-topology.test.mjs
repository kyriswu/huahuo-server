import {expect,it} from 'vitest';
import {encodeGraphTopology} from '../../src/modules/asset-graph/topology.js';
import {decodeTopology} from '../../h5-ui/src/graph/topology.js';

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
  registerContentAssetRoutes(app,{assetGraphTopology},{});
  const url='/api/v1/asset-graph/topology';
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
  }finally{await app.close();}
});
