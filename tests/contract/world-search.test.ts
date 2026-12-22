import type { FastifyInstance } from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import { buildApiServer } from '../../src/apps/api-server.js';
import { loadConfig } from '../../src/config/config.js';
import type { VerifyWorldWorkload } from '../../src/modules/external-world/search/internal-routes.js';
import { ManticoreClient } from '../../src/integrations/search-index/manticore.js';
import { dependencies, env } from '../helpers.js';
import { caller } from '../world-search-fixture.js';

const url = '/internal/v1/world/search';
const read = '/internal/v1/world/citations/read';
const token = 'a'.repeat(64);
const flags = {...env,WORLD_SEARCH_ENABLED:'true',WORLD_SEARCH_MANTICORE_URL:'http://manticore:9308',
  WORLD_SEARCH_MANTICORE_TOKEN:token};
const apps: FastifyInstance[] = [];
async function fixture(verifyWorldWorkload?:VerifyWorldWorkload, enabled=true) {
  const config = loadConfig('api-server',enabled ? flags : env);
  const app = await buildApiServer({config,dependencies:dependencies(),verifyWorldWorkload});
  apps.push(app);
  return app;
}
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(apps.splice(0).map(app=>app.close()));
});

it('keeps the API switch independent from ingestion and file search and requires a complete connection', () => {
  const config = loadConfig('api-server',flags);
  expect(config.worldSearch).toEqual({url:'http://manticore:9308',token});
  expect(config.worldEnabled).toBe(false);
  expect(config.manticore).toBeUndefined();
  expect(loadConfig('worker',flags).worldSearch).toBeUndefined();
  expect(config.worldSag2Enabled).toBe(false);
  expect(config.worldSag2MaxHops).toBe(0);
  const sag2={...flags,WORLD_SAG2_ENABLED:'true'};
  expect(loadConfig('api-server',sag2)).toMatchObject({worldSag2Enabled:true,worldSag2MaxHops:1});
  for (const hops of [0,1,2]) {
    expect(loadConfig('api-server',{...sag2,WORLD_SAG2_MAX_HOPS:String(hops)}).worldSag2MaxHops).toBe(hops);
  }
  for (const value of ['-1','3','1.5']) {
    expect(()=>loadConfig('api-server',{...sag2,WORLD_SAG2_MAX_HOPS:value})).toThrow('WORLD_SAG2_MAX_HOPS');
  }
  expect(()=>loadConfig('api-server',{...env,WORLD_SAG2_ENABLED:'true'})).toThrow('WORLD_SEARCH_ENABLED');
  expect(loadConfig('api-server',{...env,WORLD_SEARCH_ENABLED:'true',MANTICORE_URL:'http://manticore:9308',
    MANTICORE_TOKEN:token}).worldSearch).toEqual(config.worldSearch);
  expect(()=>loadConfig('api-server',{...env,WORLD_SEARCH_ENABLED:'true'})).toThrow('MANTICORE_CONFIG');
  expect(()=>loadConfig('api-server',{...flags,WORLD_SEARCH_MANTICORE_TOKEN:''})).toThrow('MANTICORE_CONFIG');
});

it('does not expose internal HTTP without both a service and deployment verifier', async () => {
  const disabled = await fixture(async()=>caller,false);
  const local = await fixture();
  expect(disabled.worldSearch).toBeUndefined();
  expect(local.worldSearch).toBeDefined();
  for (const app of [disabled,local]) {
    for (const path of [url,read]) expect((await app.inject({method:'POST',url:path,payload:{}})).statusCode).toBe(404);
  }
});

it('refuses to start the private listener with missing files or a second verifier', async()=>{
  const config=loadConfig('api-server',{...flags,WORLD_SEARCH_MTLS_ENABLED:'true',WORLD_SEARCH_MTLS_DIR:'/dev/null'});
  await expect(buildApiServer({config,dependencies:dependencies()})).rejects.toThrow('WORLD_SEARCH_MTLS_FILES');
  await expect(buildApiServer({config,dependencies:dependencies(),verifyWorldWorkload:async()=>caller}))
    .rejects.toThrow('WORLD_SEARCH_MTLS_VERIFIER');
});

it('rejects forged session and service headers before parsing or searching', async () => {
  const verify = vi.fn(async()=>undefined);
  const app = await fixture(verify);
  const post = vi.spyOn(ManticoreClient.prototype,'post');
  for (const path of [url,read]) {
    const res = await app.inject({method:'POST',url:path,payload:{workload:'admin',query:'x7'},
      headers:{'x-huahuo-user-id':'admin','x-workload':'admin'}});
    expect(res.statusCode).toBe(403);
    expect(res.json().error.code).toBe('FORBIDDEN');
  }
  expect(post).not.toHaveBeenCalled();
  expect(verify).toHaveBeenCalledTimes(2);
});

it('preserves strict types, uses only the verified scope and hides both routes from the public contract', async () => {
  const app = await fixture(async()=>({...caller,platforms:['douyin']}));
  const post = vi.spyOn(ManticoreClient.prototype,'post').mockResolvedValue({
    timed_out:false,hits:{hits:[],total:0,total_relation:'eq'},
  });
  for (const payload of [{query:'x7',limit:'5'},{query:'x7',workload:'admin'},{query:'x7',allowJev:true},{query:'x7',strategy:'unknown'},
    {query:'x7',platforms:[]},{query:'x7',mode:'hybrid'},{query:'x7',table:'world_articles_v1'}]) {
    expect((await app.inject({method:'POST',url,payload})).statusCode).toBe(400);
  }
  expect((await app.inject({method:'POST',url:url+'?limit=5',payload:{query:'x7'}})).statusCode).toBe(400);
  expect((await app.inject({method:'POST',url:read,payload:{articleId:1}})).statusCode).toBe(400);
  const out = await app.inject({method:'POST',url,payload:{query:'x7',platforms:['bilibili']}});
  expect(out.json().data).toMatchObject({status:'empty',stopReason:'no_hits',items:[]});
  expect(post).not.toHaveBeenCalled();
  const res = await app.inject({method:'POST',url,payload:{query:'x7'}});
  expect(res.statusCode).toBe(200);
  expect(res.headers['cache-control']).toBe('no-store');
  expect(res.json().data).toMatchObject({executedStrategy:'direct',scoringRounds:0,expansionRounds:0,items:[]});
  expect(JSON.parse(post.mock.calls[0]![1]).query.bool.must[1]).toEqual({in:{platform:['douyin']}});
  const missing = await app.inject({method:'POST',url:read,payload:{
    articleId:'7',part:'body',start:0,end:1,hash:'f'.repeat(64),
  }});
  expect(missing.statusCode).toBe(404);
  expect(missing.json().error.code).toBe('WORLD_CITATION_NOT_FOUND');
  expect((await app.inject({method:'POST',url:'/api/v1/world/search',payload:{query:'x7'}})).statusCode).toBe(404);
  expect(Object.keys(app.swagger().paths ?? {}).filter(path=>path.includes('/world/'))).toEqual([]);
});
