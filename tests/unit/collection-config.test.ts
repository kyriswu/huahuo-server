import { describe, expect, it } from 'vitest';
import { canonical, planIssue, platforms, totals, type Settings } from '../../src/modules/collection-config/plan.js';

function fixture(): Settings {
  return {revision:'test', topics:[
    {id:'a',path:['科技','智能','机器人'],available:true},
    {id:'b',path:['科技','智能','智能体'],available:true},
    {id:'c',path:['科技','智能','停用项'],available:false},
  ], plan:{enabled:true,times:['06:00','18:00'],platforms:platforms.map((platform,i) => ({
    platform,enabled:i===0,defaultCount:20,topics:[{tagId:'a',count:null},{tagId:'b',count:50},{tagId:'c',count:15}],
  }))}};
}
describe('collection quota and eligibility', () => {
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
