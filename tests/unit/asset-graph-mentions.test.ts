import {describe,expect,it,vi} from 'vitest';
import {extractMentions,GraphInvalidSelectionError,selectCandidates,type graphGenerator} from '../../src/modules/asset-graph/matcher.js';

const scope = {userId:'user',sessionId:'session',traceId:'trace'};
const signal = new AbortController().signal;

describe('asset graph source evidence',()=>{
  it('grounds single-character concepts and explicit aliases in exact source excerpts',async()=>{
    const text='😀《论语》讲克己复礼为仁。人工智能（AI）是一门学科。';
    const generate=vi.fn<ReturnType<typeof graphGenerator>>(async()=>({mentions:[
      {kind:'concept',term:'仁',anchor:'克己复礼为仁。'},
      {kind:'entity',term:'论语'},
      {kind:'concept',term:'人工智能',aliases:['AI','AGI']},
      {kind:'concept',term:'道',anchor:'道法自然'},
    ]}));
    const mentions=await extractMentions(text,generate,scope,signal);
    expect(mentions.map(({kind,match_key,group_key})=>({kind,match_key,group_key}))).toEqual([
      {kind:'concept',match_key:'仁',group_key:'仁'},
      {kind:'entity',match_key:'论语',group_key:'论语'},
      {kind:'concept',match_key:'人工智能',group_key:'人工智能'},
      {kind:'concept',match_key:'AI',group_key:'人工智能'},
    ]);
    expect(mentions[0]!.excerpt).toContain('克己复礼为仁。');
    expect(mentions.every(mention=>text.includes(mention.excerpt))).toBe(true);
  });

  it('preserves title-only concepts and adds bounded concept keys with real evidence',async()=>{
    const text='# 机器学习与奥卡姆剃刀\n\n表现相当时优先选择假设更少的模型。\n\n负反馈机制抵消偏差，认知失调理论解释行为，马太效应现象体现累积优势。';
    const generate=vi.fn<ReturnType<typeof graphGenerator>>(async()=>({mentions:[
      {kind:'unknown',term:'机器学习'},
      {kind:'concept',term:'奥卡姆剃刀',anchor:'模型捏造的短摘'},
      {kind:'concept',term:'负反馈机制'},
      {kind:'concept',term:'认知失调理论'},
      {kind:'concept',term:'马太效应现象'},
      {kind:'concept',term:'无依据的词'},
    ]}));
    const mentions=await extractMentions(text,generate,scope,signal);
    expect(mentions.map(mention=>[mention.match_key,mention.group_key])).toEqual([
      ['奥卡姆剃刀','奥卡姆剃刀'],['负反馈机制','负反馈机制'],['认知失调理论','认知失调理论'],
      ['马太效应现象','马太效应现象'],['负反馈','负反馈机制'],['认知失调','认知失调理论'],
    ]);
    expect(mentions[0]!.excerpt).toContain('假设更少');
    expect(mentions[4]!.excerpt).toContain('负反馈机制抵消偏差');
    expect(mentions.every(mention=>text.includes(mention.excerpt)&&mention.excerpt.length<=120)).toBe(true);
    const retried=await extractMentions(text,generate,scope,signal,true);
    expect(generate).toHaveBeenLastCalledWith({step:'extract',text},scope,signal,true);
    expect(retried.filter(mention=>mention.match_key===mention.group_key)).toHaveLength(3);
  });

  it('does not send photo resource metadata and allows legitimate zero mentions',async()=>{
    const id='00000000-0000-4000-8000-000000000001';
    const text='<KBIMAGE uuid="'+id+'" alt="照片" />\n\n随手保存';
    const generate=vi.fn<ReturnType<typeof graphGenerator>>(async()=>({mentions:[]}));
    expect(await extractMentions(text,generate,scope,signal)).toEqual([]);
    expect(generate).toHaveBeenCalledWith({step:'extract',text:'随手保存'},scope,signal);
    generate.mockClear();
    expect(await extractMentions('   ',generate,scope,signal)).toEqual([]);
    expect(generate).not.toHaveBeenCalled();
  });

  it('lets the selection model see both sides and accepts an empty result',async()=>{
    const generate=vi.fn<ReturnType<typeof graphGenerator>>(async()=>({selected:[]}));
    const candidates=[{asset_id:'a',kind:'entity' as const,match_key:'康德',
      source:'康德研究义务',excerpt:'买了一本康德的书'}];
    expect(await selectCandidates(candidates,generate,scope,signal)).toEqual([]);
    expect(generate).toHaveBeenCalledWith({step:'select',candidates:[
      {source:'康德研究义务',excerpt:'买了一本康德的书'},
    ]},scope,signal);
    generate.mockClear();
    expect(await selectCandidates([],generate,scope,signal)).toEqual([]);
    expect(generate).not.toHaveBeenCalled();
  });

  it.each([{selected:[0,0]},{selected:[1]},{selected:'0'}])('classifies invalid selection output %#',async result=>{
    const generate=vi.fn<ReturnType<typeof graphGenerator>>(async()=>result);
    await expect(selectCandidates([{asset_id:'a',kind:'concept',match_key:'观点',source:'甲方观点',excerpt:'相关材料'}],generate,scope,signal))
      .rejects.toBeInstanceOf(GraphInvalidSelectionError);
  });
});
