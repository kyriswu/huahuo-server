import {describe,expect,it} from 'vitest';
import {operations,providerIds,vendorsFor} from '../../src/integrations/data-providers/catalog.js';
import {ProviderStatus} from '../../src/integrations/data-providers/status.js';
import {providerSettings} from '../../src/modules/data-providers/settings.js';
import {validProviders} from '../../src/modules/data-providers/collection.js';
import {platforms} from '../../src/modules/collection-config/plan.js';
import {validateValues} from '../../src/modules/runtime-settings/registry.js';
import {config} from '../helpers.js';

describe('shared data provider catalog',()=>{
  it('uses fixed paths and unique per-module telemetry keys even for shared endpoints',()=>{
    expect(new Set(operations.map(row=>row.module+':'+row.path)).size).toBe(operations.length);
    for(const item of operations) {
      expect(item.path).toMatch(/^\/[a-z0-9_/-]+$/);
      expect(providerIds).toContain(item.provider);
    }
    const posts=operations.filter(op=>op.method==='POST').map(op=>op.path);
    expect(posts.sort()).toEqual(['/api/v1/douyin/search/fetch_video_search_v2','/api/v1/wechat_mp/v2/fetch_article_detail_h5']);
    expect(operations.filter(item=>item.path==='/api/douyin/get-video-detail/v2').map(row=>row.module).sort())
      .toEqual(['access','collection','import']);
    expect(operations.filter(item=>item.path==='/api/v1/douyin/web/fetch_one_video').map(row=>row.module).sort())
      .toEqual(['access','import']);
    expect(operations.filter(item=>item.path==='/api/v1/douyin/app/v3/fetch_one_video').map(row=>row.module))
      .toEqual(['collection']);
  });
  it('does not infer remote share or collection capabilities from import coverage',()=>{
    expect(vendorsFor('xiaohongshu','resolve')).toContain('dataxapi');
    expect(vendorsFor('xiaohongshu','share')).toEqual(['justone','tikhub']);
    expect(vendorsFor('bilibili','media')).toEqual(['tikhub','dataxapi']);
    expect(vendorsFor('bilibili','detail')).toEqual(['justone','tikhub']);
    expect(vendorsFor('bilibili','share')).toEqual([]);
    expect(vendorsFor('wechat','search')).toEqual([]);
    expect(vendorsFor('wechat_channels','share')).toEqual([]);
    expect(new Set(providerSettings.map(item=>item.key)).size).toBe(providerSettings.length);
    for(const platform of platforms) {
      const key='collectionProvider.'+platform;
      const choice=validateValues({},config('worker'))[key];
      if (!validProviders(platform,choice)) throw Error('Unsupported collection default');
      const automatic={...choice,search:'dataxapi',autoSwitch:true};
      expect(validateValues({[key]:automatic},config('worker'))[key]).toEqual(automatic);
      for(const bad of [null,{},'tikhub',{...choice,search:'unsupported'},{...choice,autoSwitch:'true'}])
        expect(()=>validateValues({[key]:bad},config('worker'))).toThrow('CONFIGURATION_INVALID');
    }
  });
  it('reports missing telemetry separately from zero calls when there is no cache',async()=>{
    const status=new ProviderStatus('no-cache',undefined);
    status.record('/api/douyin/get-video-detail/v2','failed',230);
    const report=await status.report();
    expect(report.operations.every(row=>row.today===null && row.called===null)).toBe(true);
    expect(await status.configured('collection')).toBeNull();
  });
});
