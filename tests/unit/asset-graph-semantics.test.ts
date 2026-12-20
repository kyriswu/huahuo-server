import {describe,expect,it,vi} from 'vitest';
import type pg from 'pg';
import {findGraphCandidates} from '../../src/modules/asset-graph/candidates.js';
import {extractSemantics,GraphInvalidSelectionError,selectCandidates,type graphGenerator,type SemanticItem} from '../../src/modules/asset-graph/matcher.js';
import {graphKeywordTerms,keywordPairEvidence,refineVectorPairEvidence} from '../../src/modules/asset-graph/keyword.js';

const scope = {userId:'user',sessionId:'session',traceId:'trace'};
const signal = new AbortController().signal;

describe('asset graph source evidence',()=>{
  it('recalls original excerpt phrases and preserves the matching evidence pair',()=>{
    const source=[
      {text:'摄影构图',evidence:'先选择拍摄对象。'},
      {text:'奥卡姆剃刀与简洁假设',evidence:'奥卡姆剃刀优先选择简单解释。'},
    ];
    const target=[
      {text:'Other material',evidence:'An unrelated English note.'},
      {text:'奥卡姆剃刀与实践',evidence:'以奥卡姆剃刀检验新的理论。'},
    ];
    const terms=graphKeywordTerms(source);
    expect(terms).toContain('奥卡姆剃刀');
    expect(terms).not.toContain('摄影');
    expect(keywordPairEvidence(source,target,terms)).toEqual({source:source[1]!.evidence,excerpt:target[1]!.evidence});
  });

  it('refines a vector pair only when distinct shared words expand the primary matches',()=>{
    const item = (evidence:string, extraEvidence:string[]=[]):SemanticItem => ({text:evidence,evidence,extraEvidence});
    const terms = ['river','bridge','trail'];
    const target = item('river bridge trail');
    expect(refineVectorPairEvidence(item('river',['bridge','bridge trail']),target,terms)).toBeUndefined();
    expect(refineVectorPairEvidence(item('river',['river BRIDGE']),target,terms))
      .toEqual({source:'river BRIDGE',excerpt:'river bridge trail'});
    expect(refineVectorPairEvidence(item('other',['bridge bridge']),target,['bridge','bridge'])).toBeUndefined();
    expect(refineVectorPairEvidence(item('river',['river bridges']),target,terms)).toBeUndefined();
    expect(refineVectorPairEvidence(item('river',['river bridge','river trail']),
      item('river trail',['river bridge']),terms)).toEqual({source:'river trail',excerpt:'river trail'});
    expect(refineVectorPairEvidence(item('river bridge',['river bridge trail']),
      item('river trail',['river bridge']),terms)).toEqual({source:'river bridge',excerpt:'river bridge'});
    expect(refineVectorPairEvidence(item('river',['river bridge','river bridge trail']),
      item('river trail',['river bridge trail']),terms)).toEqual({source:'river bridge trail',excerpt:'river bridge trail'});
  });

  it.each([8,3])('bounds %i vector hits to three assets, refines overlap and adds independent keyword candidates',async count=>{
    const items:SemanticItem[] = [
      {text:'other source topic',evidence:'river bridge trail storm'},
      {text:'crossing',evidence:'river',extraEvidence:['River bridge']},
      {text:'weather',evidence:'weather'},
    ];
    const target:SemanticItem[] = [
      {text:'other target topic',evidence:'river bridge trail storm'},
      {text:'crossing',evidence:'river',extraEvidence:['river bridge']},
    ];
    const rows = Array.from({length:10},(_,i)=>({asset_id:'asset-'+i,source_version:'v'+i,index_generation:String(i+1),
      title:'Title '+i,semantics:target}));
    const query = vi.fn(async()=>({rows}));
    const db = {query} as unknown as Pick<pg.Pool,'query'>;
    const hits = rows.map((row,i)=>({assetId:row.asset_id,version:row.source_version,generation:row.index_generation,
      slot:1,distance:i/100}));
    const vectorHits = hits.slice(0,count);
    const keywordHits = [{...hits[8]!,slot:0},{...hits[9]!,slot:0},
      {...vectorHits[2]!,slot:0},{...hits[0]!,slot:0,version:'stale'}];
    const candidateSource = {title:'Source',terms:['river','bridge','trail','storm']};
    const matches = await findGraphCandidates(db,'user','source',items,[[],vectorHits,[]],candidateSource,keywordHits);
    const expectedIds = [...vectorHits.slice(0,3), hits[8]!, hits[9]!].map(hit=>hit.assetId);
    expect(matches.map(match=>match.asset_id)).toEqual(expectedIds);
    expect(matches.slice(0,3).every(match=>match.channel==='vector')).toBe(true);
    expect(matches.slice(3).every(match=>match.channel==='keyword')).toBe(true);
    expect(matches[0]).toMatchObject({source:'river',excerpt:'river'});
    expect(matches[2]).toEqual({asset_id:vectorHits[2]!.assetId,generation:vectorHits[2]!.generation,
      source:'River bridge',excerpt:'river bridge',sourceTitle:'Source',targetTitle:rows[2]!.title,channel:'vector'});
    expect(query).toHaveBeenCalledOnce();
    const low = {...hits[8]!,distance:0.56};
    const independent = await findGraphCandidates(db,'user','source',items,[[low],[],[]],candidateSource,[{...low,slot:0}]);
    expect(independent).toMatchObject([{asset_id:low.assetId,channel:'keyword'}]);
  });

  it('retains grounded independent points and skips invented evidence',async()=>{
    const text='😀《论语》讲克己复礼为仁。人工智能（AI）是一门学科。';
    const items=[{text:'仁与克己复礼',evidence:'克己复礼为仁。'},{text:'AI',evidence:'人工智能（AI）是一门学科。'}];
    const generate=vi.fn<ReturnType<typeof graphGenerator>>(async()=>({items:[...items,{text:'道',evidence:'无依据'}]}));
    expect(await extractSemantics(text,generate,scope,signal)).toEqual(items);
    generate.mockResolvedValueOnce({items:[{text:'道',evidence:'无依据'}]});
    await expect(extractSemantics(text,generate,scope,signal,true)).rejects.toThrow('INVALID_EXTRACTION');
  });

  it('reserves primary evidence and accepts at most five grounded excerpts per asset',async()=>{
    const source='跑步时热身。沿绿道往返。中途补水。控制呼吸。休息一天。力量训练后拉伸。';
    const generate=vi.fn<ReturnType<typeof graphGenerator>>(async()=>({items:[
      {text:'跑步训练',evidence:'跑步时热身。',extraEvidence:['不存在。','沿绿道往返。','中途补水。','控制呼吸。','休息一天。']},
      {text:'力量训练',evidence:'力量训练后拉伸。',extraEvidence:['控制呼吸。']},
    ]}));
    const items=await extractSemantics(source,generate,scope,signal);
    expect(items).toEqual([
      {text:'跑步训练',evidence:'跑步时热身。',extraEvidence:['沿绿道往返。','中途补水。','控制呼吸。']},
      {text:'力量训练',evidence:'力量训练后拉伸。'},
    ]);
    const terms=graphKeywordTerms(items);
    expect(terms).toContain('补水');
    expect(keywordPairEvidence(items,[{text:'骑行',evidence:'骑行途中及时补水。'}],terms))
      .toEqual({source:'中途补水。',excerpt:'骑行途中及时补水。'});
  });

  it('does not send photo resource metadata and allows legitimate empty semantics',async()=>{
    const id='00000000-0000-4000-8000-000000000001';
    const text='<KBIMAGE uuid="'+id+'" alt="照片" />\n\n随手保存';
    const generate=vi.fn<ReturnType<typeof graphGenerator>>(async()=>({items:[]}));
    expect(await extractSemantics(text,generate,scope,signal)).toEqual([]);
    expect(generate).toHaveBeenCalledWith({step:'extract',text:'随手保存'},scope,signal);
    generate.mockClear();
    expect(await extractSemantics('   ',generate,scope,signal)).toEqual([]);
    expect(generate).not.toHaveBeenCalled();
  });

  it('lets the selection model see both sides and accepts an empty result',async()=>{
    const generate=vi.fn<ReturnType<typeof graphGenerator>>(async()=>({selected:[],displayPriorities:[]}));
    const candidates=[{asset_id:'a',generation:'1',
      sourceTitle:'',targetTitle:'',channel:'vector' as const,
      source:'康德研究义务',excerpt:'买了一本康德的书'}];
    expect(await selectCandidates(candidates,generate,scope,signal)).toEqual([]);
    expect(generate).toHaveBeenCalledWith({step:'select',candidates:[
      {source:'康德研究义务',excerpt:'买了一本康德的书'},
    ]},scope,signal);
    generate.mockClear();
    expect(await selectCandidates([],generate,scope,signal)).toEqual([]);
    expect(generate).not.toHaveBeenCalled();
  });

  it.each([{selected:[0,0],displayPriorities:[2,2]},{selected:[1],displayPriorities:[2]},{selected:'0'},{selected:[0],displayPriorities:[0]}])('classifies invalid selection output %#',async result=>{
    const generate=vi.fn<ReturnType<typeof graphGenerator>>(async()=>result);
    await expect(selectCandidates([{asset_id:'a',generation:'1',sourceTitle:'',targetTitle:'',channel:'vector',source:'甲方观点',excerpt:'相关材料'}],generate,scope,signal))
      .rejects.toBeInstanceOf(GraphInvalidSelectionError);
  });
});
