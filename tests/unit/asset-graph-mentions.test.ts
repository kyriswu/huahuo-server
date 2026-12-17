import {describe,expect,it,vi} from 'vitest';
import {extractMentions,selectCandidates,type graphGenerator} from '../../src/modules/asset-graph/matcher.js';

const scope = {userId:'user',sessionId:'session',traceId:'trace'};
const signal = new AbortController().signal;

describe('asset graph source evidence',()=>{
  it('grounds single-character concepts and explicit aliases in exact source positions',async()=>{
    const text='😀《论语》讲克己复礼为仁。人工智能（AI）是一门学科。';
    const generate=vi.fn<ReturnType<typeof graphGenerator>>(async()=>({mentions:[
      {kind:'concept',term:'仁',excerpt:'克己复礼为仁。'},
      {kind:'entity',term:'论语',excerpt:'《论语》讲克己复礼为仁。'},
      {kind:'concept',term:'人工智能',aliases:['AI','AGI'],excerpt:'人工智能（AI）是一门学科。'},
      {kind:'concept',term:'道',excerpt:'道法自然'},
    ]}));
    const mentions=await extractMentions(text,generate,scope,signal);
    expect(mentions.map(({kind,match_key,group_key})=>({kind,match_key,group_key}))).toEqual([
      {kind:'concept',match_key:'仁',group_key:'仁'},
      {kind:'entity',match_key:'论语',group_key:'论语'},
      {kind:'concept',match_key:'人工智能',group_key:'人工智能'},
      {kind:'concept',match_key:'AI',group_key:'人工智能'},
    ]);
    expect(Array.from(text).slice(mentions[0]!.evidence_start,
      mentions[0]!.evidence_start+mentions[0]!.evidence_length).join('')).toBe('克己复礼为仁。');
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
    const candidates=[{asset_id:'a',source_revision:'version',photo_identity:null,
      source:'康德研究义务',excerpt:'买了一本康德的书'}];
    expect(await selectCandidates(candidates,generate,scope,signal)).toEqual([]);
    expect(generate).toHaveBeenCalledWith({step:'select',candidates:[
      {source:'康德研究义务',excerpt:'买了一本康德的书'},
    ]},scope,signal);
    generate.mockClear();
    expect(await selectCandidates([],generate,scope,signal)).toEqual([]);
    expect(generate).not.toHaveBeenCalled();
  });
});
