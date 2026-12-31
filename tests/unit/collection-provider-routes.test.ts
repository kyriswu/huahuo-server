import Fastify from 'fastify';
import { expect, it, vi } from 'vitest';
import { failure } from '../../src/contracts/envelope.js';
import { ProviderStatus } from '../../src/integrations/data-providers/status.js';
import { registerProviderRoutes } from '../../src/modules/data-providers/admin-routes.js';
import { defaultProviders } from '../../src/modules/data-providers/collection.js';
import { validateValues } from '../../src/modules/runtime-settings/registry.js';
import type { RuntimeSettings } from '../../src/modules/runtime-settings/service.js';
import { config } from '../helpers.js';

it('saves an explicit auto-switch flag without coercion and removes it when disabled',async()=>{
  const app=Fastify({ajv:{customOptions:{removeAdditional:false}}});
  app.setErrorHandler((error,req,reply)=>{
    const status=(error as {statusCode?:number}).statusCode??500;
    return reply.code(status).send(failure('TEST_ERROR','Rejected',req.id));
  });
  const values=validateValues({},config('worker'));
  const save=vi.fn(async (_category:string,patch:Record<string,unknown>)=>{
    Object.assign(values,patch);
    return {revision:2};
  });
  const settings={load:async()=>({revision:1,values}),save} as unknown as RuntimeSettings;
  const status=new ProviderStatus('no-cache',undefined);
  vi.spyOn(status,'configured').mockImplementation(async role=>role==='collection'?['justone']:['dataxapi']);
  registerProviderRoutes(app,settings,status,{auth:async()=>{},csrf:async()=>{},
    scope:()=>({role:'superadmin',adminId:'test',sessionId:'test',username:'test'})});
  const base='/admin/api/v1/link-providers';
  const original=defaultProviders('douyin');
  const write=(providers:unknown)=>app.inject({method:'PUT',url:base+'/collection/douyin',payload:{revision:1,providers}});
  const read=async()=> (await app.inject({url:base})).json().data.collectionSources;
  try {
    expect(await read()).toContainEqual({platform:'douyin',providers:original});
    for(const autoSwitch of ['true','false',null,1,0,[true],{}]) {
      expect((await write({...original,autoSwitch})).statusCode).toBe(400);
    }
    expect((await write({...original,autoSwitch:true,search:'dataxapi'})).statusCode).toBe(503);
    expect(save).not.toHaveBeenCalled();
    const enabled={...original,autoSwitch:true};
    expect((await write(enabled)).statusCode).toBe(200);
    expect(await read()).toContainEqual({platform:'douyin',providers:enabled});
    expect((await write({...original,autoSwitch:false})).statusCode).toBe(200);
    expect(save.mock.calls.at(-1)?.[1]).toEqual({'collectionProvider.douyin':original});
    expect(await read()).toContainEqual({platform:'douyin',providers:original});
  } finally { await app.close(); }
});
