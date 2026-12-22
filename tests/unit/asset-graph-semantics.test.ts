import {describe,expect,it,vi} from 'vitest';
import type pg from 'pg';
import {findGraphCandidates,mergeGraphCandidates} from '../../src/modules/asset-graph/candidates.js';
import {extractSemantics,GraphInvalidSelectionError,selectCandidates,type graphGenerator,type SemanticItem} from '../../src/modules/asset-graph/matcher.js';
import {graphKeywordTerms,refineVectorPairEvidence} from '../../src/modules/asset-graph/keyword.js';

const scope = {userId:'user',sessionId:'session',traceId:'trace'};
const signal = new AbortController().signal;

describe('asset graph source evidence',()=>{
  it('takes original excerpt phrases for local evidence refinement',()=>{
    const source=[
      {text:'摄影构图',evidence:'先选择拍摄对象。'},
      {text:'奥卡姆剃刀与简洁假设',evidence:'奥卡姆剃刀优先选择简单解释。'},
    ];
    const terms=graphKeywordTerms(source);
    expect(terms).toContain('奥卡姆剃刀');
    expect(terms).not.toContain('摄影');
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

  it('takes vector top three plus the strongest additional dual hit and keeps deep evidence independent',async()=>{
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
      slot:1,distance:i<2?.1+i*.1:.3+i/100}));
    const candidateSource = {title:'Source',terms:['river','bridge','trail','storm']};
    const keywordHits = [hits[0]!,hits[6]!,hits[4]!].map(hit=>({...hit,slot:0}));
    const matches = await findGraphCandidates(db,'user','source',items,[[],hits,[]],candidateSource,keywordHits);
    expect(matches.direct.map(match=>match.asset_id)).toEqual([hits[0]!,hits[1]!,hits[2]!,hits[4]!].map(hit=>hit.assetId));
    expect(matches.deep.map(match=>match.asset_id)).toEqual(hits.slice(2,5).map(hit=>hit.assetId));
    expect(matches.direct[0]).toMatchObject({source:'River bridge',excerpt:'river bridge',similarity:.9});
    expect(matches.direct[1]).toMatchObject({source:'river',excerpt:'river'});
    expect(matches.deep[0]).toMatchObject({asset_id:hits[2]!.assetId,generation:hits[2]!.generation,
      source:'River bridge',excerpt:'river bridge',sourceTitle:'Source',targetTitle:rows[2]!.title});
    expect(mergeGraphCandidates(matches)).toEqual([
      {...matches.deep[0],reviewMask:3}, {...matches.deep[1],reviewMask:1}, {...matches.deep[2],reviewMask:3},
      {...matches.direct[0],reviewMask:2}, {...matches.direct[1],reviewMask:2},
    ]);
    expect(query).toHaveBeenCalledOnce();
    const invalid = [{...hits[8]!,distance:0.56},{...hits[0]!,version:'stale'}];
    expect(await findGraphCandidates(db,'user','source',items,[invalid,[],[]],candidateSource,keywordHits)).toEqual({direct:[],deep:[]});
  });

  it('keeps the existing vector floor and deep distance window and skips stale or keyword-only hits',async()=>{
    const items: SemanticItem[] = [{text:'river trail',evidence:'river trail'}];
    const rows = Array.from({length:27},(_,i)=>({asset_id:'asset-'+i,source_version:'v'+i,index_generation:String(i+1),
      title:'Title '+i,semantics:items}));
    const db = {query:vi.fn(async()=>({rows}))} as unknown as Pick<pg.Pool,'query'>;
    const hits = rows.map((row,i)=>({assetId:row.asset_id,version:row.source_version,generation:row.index_generation,
      slot:0,distance:i<22?(i+3)/100:i<26?.3+(i-22)/100:.56}));
    const matches = await findGraphCandidates(db,'user','source',items,[[...hits].reverse()],
      {title:'Source',terms:['river','trail']},[
        {...hits[4]!,version:'stale'}, hits[26]!, {...hits[5]!,generation:'stale'},
      ]);
    expect(matches.direct.map(match=>match.asset_id)).toEqual(rows.slice(0,3).map(row=>row.asset_id));
    expect(matches.deep.map(match=>match.asset_id)).toEqual(rows.slice(22,25).map(row=>row.asset_id));
    const boundary = await findGraphCandidates(db,'user','source',items,[[hits[21]!]],
      {title:'Source',terms:[]},[]);
    expect(boundary.direct[0]).toMatchObject({similarity:.76});
    expect(boundary.deep).toEqual([]);
    const keywordOnly = await findGraphCandidates(db,'user','source',items,[[hits[0]!,hits[1]!,hits[2]!]],
      {title:'Source',terms:['river']},[hits[5]!]);
    expect(keywordOnly.direct.map(match=>match.asset_id)).toEqual(rows.slice(0,3).map(row=>row.asset_id));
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
      sourceTitle:'',targetTitle:'',similarity:.5,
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
    await expect(selectCandidates([{asset_id:'a',generation:'1',sourceTitle:'',targetTitle:'',similarity:.5,source:'甲方观点',excerpt:'相关材料'}],generate,scope,signal))
      .rejects.toBeInstanceOf(GraphInvalidSelectionError);
  });
});
