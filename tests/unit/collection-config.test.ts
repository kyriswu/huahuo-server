import { describe, expect, it } from 'vitest';
import { canonical, planIssue, platforms, totals, type Settings } from '../../src/modules/collection-config/plan.js';
import { defaultProviders, validProviders } from '../../src/modules/collection-config/providers.js';

function fixture(): Settings {
  return {revision:'test', topics:[
    {id:'a',path:['科技','智能','机器人'],available:true},
    {id:'b',path:['科技','智能','智能体'],available:true},
    {id:'c',path:['科技','智能','停用项'],available:false},
  ], plan:{enabled:true,times:['06:00','18:00'],platforms:platforms.map((platform,i) => ({
    platform,enabled:i===0,defaultCount:20,providers:defaultProviders(platform),
    topics:[{tagId:'a',count:null},{tagId:'b',count:50},{tagId:'c',count:15}],
  }))}};
}
describe('collection quota and eligibility', () => {
  it('keeps provider choices independent of topic quotas, object key order and other platforms', () => {
    const current = fixture();
    const plan = structuredClone(current.plan);
    const bili = plan.platforms[2]!;
    expect(bili.providers).toEqual({search:'justone',detail:'justone',fallback:'tikhub',media:'tikhub'});
    bili.providers = {media:'tikhub',fallback:'tikhub',detail:'justone',search:'justone'};
    expect(JSON.stringify(canonical(plan))).toBe(JSON.stringify(current.plan));
    bili.providers.detail='tikhub';
    expect(planIssue(plan,current)).toBe('COLLECTION_PROVIDER_INVALID');
    bili.providers.fallback='justone';
    expect(planIssue(plan,current)).toBeUndefined();
    expect(totals(plan,current.topics)).toEqual(totals(current.plan,current.topics));
    expect(defaultProviders('bilibili').detail).toBe('justone');
  });
  it('allows standalone JustOneAPI and requires an independent stream for TikHub Bilibili details', () => {
    const standalone = {search:'justone',detail:'justone',fallback:null,media:null};
    for (const platform of platforms) expect(validProviders(platform,standalone)).toBe(true);
    for (const invalid of [undefined, null, {}, {...standalone, token:'not-a-vendor'},
      {...standalone,media:'justone'}, {...standalone,search:'unknown'}, {...standalone,detail:'tikhub'},
      {...standalone,fallback:'tikhub'}, {...standalone,fallback:'justone'}]) {
      expect(validProviders('bilibili',invalid)).toBe(false);
    }
    expect(validProviders('douyin', {...standalone, media:'tikhub'})).toBe(false);
  });
  it('inherits defaults live, skips paused topics, and separates platform and global switches', () => {
    const {plan,topics} = fixture();
    expect(totals(plan,topics)).toMatchObject({perRun:70,perDay:140});
    plan.platforms[0]!.defaultCount=30;
    plan.platforms[1]!.enabled=true;
    expect(totals(plan,topics).perDay).toBe(300);
    plan.enabled=false;
    expect(totals(plan,topics).perDay).toBe(0);
    expect(totals(plan,topics).rows[0]).toMatchObject({selected:3,paused:1,perRun:80});
  });
  it('accepts unchanged disabled references and removal but rejects changes', () => {
    const current = fixture();
    const plan = structuredClone(current.plan);
    expect(planIssue(plan,current)).toBeUndefined();
    plan.platforms[0]!.topics[2]!.count=null;
    expect(planIssue(plan,current)).toBe('COLLECTION_TOPIC_DISABLED');
    plan.platforms[0]!.topics.pop();
    expect(planIssue(plan,current)).toBeUndefined();
  });
  it('normalizes order without changing overrides, and rejects duplicate times', () => {
    const current = fixture();
    const plan = structuredClone(current.plan);
    plan.times.reverse();
    plan.platforms.reverse();
    plan.platforms[1]!.topics.reverse();
    expect(canonical(plan)).toEqual(current.plan);
    plan.times.push('18:00');
    expect(planIssue(plan,current)).toBe('COLLECTION_TIME_INVALID');
  });
});
