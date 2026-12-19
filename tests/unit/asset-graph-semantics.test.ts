import {describe,expect,it,vi} from 'vitest';
import {extractSemantics,GraphInvalidSelectionError,selectCandidates,type graphGenerator} from '../../src/modules/asset-graph/matcher.js';

const scope = {userId:'user',sessionId:'session',traceId:'trace'};
const signal = new AbortController().signal;

describe('asset graph source evidence',()=>{
  it('retains grounded independent points and skips invented evidence',async()=>{
    const text='😀《论语》讲克己复礼为仁。人工智能（AI）是一门学科。';
    const items=[{text:'仁与克己复礼',evidence:'克己复礼为仁。'},{text:'AI',evidence:'人工智能（AI）是一门学科。'}];
    const generate=vi.fn<ReturnType<typeof graphGenerator>>(async()=>({items:[...items,{text:'道',evidence:'无依据'}]}));
    expect(await extractSemantics(text,generate,scope,signal)).toEqual(items);
    generate.mockResolvedValueOnce({items:[{text:'道',evidence:'无依据'}]});
    await expect(extractSemantics(text,generate,scope,signal,true)).rejects.toThrow('INVALID_EXTRACTION');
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
    const generate=vi.fn<ReturnType<typeof graphGenerator>>(async()=>({selected:[]}));
    const candidates=[{asset_id:'a',generation:'1',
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
    await expect(selectCandidates([{asset_id:'a',generation:'1',source:'甲方观点',excerpt:'相关材料'}],generate,scope,signal))
      .rejects.toBeInstanceOf(GraphInvalidSelectionError);
  });
});
