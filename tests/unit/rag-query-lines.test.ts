import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { buildBase } from '../../src/apps/base.js';
import { registerRagRoutes } from '../../src/modules/rag/routes.js';
import type { RagQueryService } from '../../src/modules/rag/query-service.js';
import { config, dependencies } from '../helpers.js';

it('only registers the current content-asset query surfaces',async()=>{
 const app=await buildBase({config:config(),dependencies:dependencies()}),query=vi.fn<RagQueryService['query']>(async()=>({mode:'keyword',query:'needle',results:[]}));
 registerRagRoutes(app,{query} as unknown as RagQueryService);
 const headers={'x-huahuo-user-id':randomUUID(),'x-huahuo-session-id':randomUUID(),'x-huahuo-auth-method':'bearer'};
 try{
  for(const url of ['/api/v1/rag/query','/api/v1/kb/content-assets/query']){
   const response=await app.inject({method:'POST',url,headers,payload:{query:'needle'}});
   expect(response.statusCode,response.body).toBe(200);
   expect(query.mock.lastCall?.[1]).toMatchObject({sourceType:'content_asset'});
   expect((await app.inject({method:'POST',url,headers,payload:{query:'needle',sourceType:'file'}})).statusCode).toBe(400);
  }
  for(const url of ['/api/v1/kb/documents/query','/api/v1/rag/ingestions','/api/v1/text-ingestions','/api/v1/kb/notes/query'])
   expect((await app.inject({method:'POST',url,headers,payload:{query:'needle'}})).statusCode).toBe(404);
  expect(query).toHaveBeenCalledTimes(2);
 }finally{await app.close();}
});
