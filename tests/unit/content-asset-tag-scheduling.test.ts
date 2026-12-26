import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { expect, it, vi } from 'vitest';
import { buildBase } from '../../src/apps/base.js';
import { registerContentAssetRoutes } from '../../src/modules/content-assets/routes.js';
import { ContentAssetService } from '../../src/modules/content-assets/service.js';
import type { StorageService } from '../../src/modules/storage/service.js';
import { config, dependencies } from '../helpers.js';

it('does not register automatic tag routes or access storage for them',async()=>{
 const cfg=config(),id=randomUUID();
 const connect=vi.fn();
 const contentAssets=new ContentAssetService({connect} as unknown as pg.Pool,cfg.appTokenSecret!,cfg);
 const app=await buildBase({config:cfg,dependencies:dependencies()});
 registerContentAssetRoutes(app,contentAssets,{} as StorageService);
 try{
  for(const path of ['tag-extractions',`tag-suggestions/${id}/apply`]){
   const result=await app.inject({method:'POST',url:`/api/v1/content-assets/${id}/${path}`,payload:{}});
   expect(result.statusCode,result.body).toBe(404);
  }
  expect(connect).not.toHaveBeenCalled();
 }finally{await app.close();}
});
