import { expect,it } from 'vitest';
import { worldGrants } from '../../src/http/world-mtls.js';
import { loadConfig } from '../../src/config/config.js';
import { env } from '../helpers.js';

const flags={...env,WORLD_SEARCH_ENABLED:'true',WORLD_SEARCH_MANTICORE_URL:'http://localhost:9308',
  WORLD_SEARCH_MANTICORE_TOKEN:'a'.repeat(64),WORLD_SEARCH_MTLS_ENABLED:'true',WORLD_SEARCH_MTLS_DIR:'/run/test'};
it('opts in only on the API and rejects missing search, invalid paths, addresses and port conflicts',()=>{
  expect(loadConfig('api-server',env).worldSearchMtls).toBeUndefined();
  expect(loadConfig('worker',flags).worldSearchMtls).toBeUndefined();
  expect(loadConfig('api-server',flags).worldSearchMtls).toEqual({host:'127.0.0.1',port:9443,directory:'/run/test'});
  for (const extra of [{WORLD_SEARCH_ENABLED:'false'},{WORLD_SEARCH_MTLS_DIR:''},{WORLD_SEARCH_MTLS_DIR:'relative'},
    {WORLD_SEARCH_MTLS_HOST:'*'},{WORLD_SEARCH_MTLS_PORT:'3000'},{WORLD_SEARCH_MTLS_PORT:'9464'},
    {WORLD_SEARCH_MTLS_PORT:'0'},{WORLD_SEARCH_MTLS_ENABLED:'1'}]) {
    expect(()=>loadConfig('api-server',{...flags,...extra})).toThrow('INVALID_CONFIG:WORLD_SEARCH');
  }
});

it('pins one service per leaf, allows overlap for rotation and defaults to no model access',()=>{
  const fp='ab'.repeat(32), rotated='cd'.repeat(32);
  const row={workload:'reader',platforms:['douyin'],fingerprints:[fp,rotated]};
  const grant=worldGrants([row]);
  row.platforms.push('bilibili');
  expect(grant(Array(32).fill('AB').join(':'))).toEqual({workload:'reader',platforms:['douyin'],allowJev:false});
  expect(grant(rotated)).toBe(grant(fp));
  expect(grant('ac'.repeat(32))).toBeUndefined();
  for (const invalid of [[],null,[{...row,platforms:[]}],[{...row,platforms:['all']}],[{...row,allowJev:'false'}],
    [{...row,extra:true}],[{...row,workload:''}],[{...row,fingerprints:['bad']}],
    [row,{...row,fingerprints:['00'.repeat(32)]}],[row,{...row,workload:'other',fingerprints:[fp.toUpperCase()]}]]) {
    expect(()=>worldGrants(invalid)).toThrow('WORLD_SEARCH_MTLS_GRANTS');
  }
});
