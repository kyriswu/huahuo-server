import { describe, expect, it } from 'vitest';
import { canonical, planIssue, platforms, totals, type Settings } from '../../src/modules/collection-config/plan.js';
import { collectionCandidates, defaultProviders, providerOptions, providersConfigured, sameProviders, validProviders } from '../../src/modules/data-providers/collection.js';

function fixture(): Settings {
  return {revision:'test', topics:[
    {id:'a',path:['科技','机器人'],available:true},
    {id:'b',path:['科技','智能体'],available:true},
    {id:'c',path:['科技','停用项'],available:false},
  ], plan:{enabled:true,times:['06:00','18:00'],platforms:platforms.map((platform,i) => ({
    platform,enabled:i===0,defaultCount:20,
    topics:[{tagId:'a',count:null},{tagId:'b',count:50},{tagId:'c',count:15}],
  }))}};
}
describe('collection quota and eligibility', () => {
  it('requires an explicit boolean opt-in and retains the old four-field defaults',()=>{
    for (const platform of platforms) {
      const original=defaultProviders(platform);
      expect(original).not.toHaveProperty('autoSwitch');
      for (const autoSwitch of [true,false]) {
        const choice={...original,autoSwitch};
        expect(validProviders(platform,choice)).toBe(true);
        expect(sameProviders(original,choice)).toBe(!autoSwitch);
        expect(providersConfigured(choice,['justone','tikhub'])).toBe(true);
        expect(providersConfigured(choice,[])).toBe(false);
      }
      for (const autoSwitch of [undefined,null,'false',1,0,[],{}]) {
        expect(validProviders(platform,{...original,autoSwitch})).toBe(false);
      }
      expect(validProviders(platform,{...original,autoSwitch:true,other:true})).toBe(false);
    }
  });
  it('tries the selected providers first and limits extra candidates to configured capabilities',()=>{
    const all=['justone','tikhub','dataxapi'];
    const plan={...defaultProviders('douyin'),search:'tikhub',fallback:'dataxapi'} as const;
    expect(collectionCandidates('douyin',plan,all)).toEqual({
      search:['tikhub'],detail:['justone','dataxapi'],media:[],
    });
    const auto={...plan,autoSwitch:true};
    expect(collectionCandidates('douyin',auto,all)).toEqual({
      search:['tikhub','justone','dataxapi'],detail:['justone','dataxapi','tikhub'],media:[],
    });
    expect(collectionCandidates('douyin',auto,['dataxapi'])).toEqual({
      search:['dataxapi'],detail:['dataxapi'],media:[],
    });
    expect(collectionCandidates('xiaohongshu',{...defaultProviders('xiaohongshu'),autoSwitch:true},all).detail)
      .toEqual(['tikhub','justone','dataxapi']);
  });
  it('keeps Bilibili single-part media out of manual choices and respects disabled independent streams',()=>{
    const all=['justone','tikhub','dataxapi'];
    const auto={...defaultProviders('bilibili'),autoSwitch:true};
    expect(providerOptions('bilibili').media).toEqual(['tikhub']);
    for(const key of ['media','detail','fallback'])expect(validProviders('bilibili',{...auto,[key]:'dataxapi'})).toBe(false);
    expect(collectionCandidates('bilibili',auto,all)).toEqual({
      search:['tikhub','justone','dataxapi'],detail:['justone','tikhub'],media:['tikhub','dataxapi'],
    });
    expect(collectionCandidates('bilibili',{...auto,fallback:null,media:null},all)).toEqual({
      search:['tikhub','justone','dataxapi'],detail:['justone'],media:[],
    });
    expect(collectionCandidates('bilibili',auto,['justone']).detail).toEqual(['justone']);
  });
  it('keeps provider choices independent of topic quotas, object key order and other platforms', () => {
    const current = fixture();
    const plan = structuredClone(current.plan);
    const bili=defaultProviders('bilibili');
    expect(bili).toEqual({search:'tikhub',detail:'justone',fallback:'tikhub',media:'tikhub'});
    bili.detail='tikhub';
    expect(validProviders('bilibili',bili)).toBe(false);
    bili.fallback='justone';
    expect(validProviders('bilibili',bili)).toBe(true);
    expect(canonical(plan)).toEqual(current.plan);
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
