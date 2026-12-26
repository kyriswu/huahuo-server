import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../../src/config/config.js';
import { createJevClient } from '../../src/lib/jev/index.js';
import { createClassifier, createSelector } from '../../src/modules/news-tagging/classifier.js';
import { validateDecision, type Article, type Candidate, type Tag } from '../../src/modules/news-tagging/contracts.js';
import { createJevJudge, excerpt } from '../../src/modules/news-tagging/jev.js';
import { createRecall } from '../../src/modules/news-tagging/recall.js';
import { env } from '../helpers.js';

const signal = new AbortController().signal;
const photo: Tag = {id:'photo',path:['艺术','创作','摄影']};
const snow: Tag = {id:'ski',path:['户外','运动','滑雪']};
const article: Article = {title:'雪场拍照姿势',text:'滑雪场用手机拍照，讲解构图。',topics:['雪场'],sourceTagIds:['ski']};
const recall = createRecall();

describe('closed catalog news classification',()=>{
  it('allows missing Jev credentials or model only where automatic tagging can queue work',()=>{
    expect(loadConfig('worker',env).worldEnabled).toBe(false);
    const opts={...env,WORLD_ENABLED:'true',WORKER_QUEUES:'maintenance',
      MANTICORE_URL:'http://manticore:9308',MANTICORE_TOKEN:'f'.repeat(64)};
    expect(loadConfig('worker',opts).jev).toBeUndefined();
    const missing={...opts,TYPESAFE_API_KEY:'fixture-key',JEV_MODEL:''};
    expect(loadConfig('worker',missing).jev).toBeUndefined();
    expect(loadConfig('worker',{...opts,JEVMODEL_API_KEY:'fixture-key'}).jev).toBeUndefined();
    expect(()=>loadConfig('api-server',missing)).toThrow('INVALID_CONFIG:JEV_MODEL');
    expect(()=>loadConfig('worker',{...missing,WORLD_ENABLED:'false'})).toThrow('INVALID_CONFIG:JEV_MODEL');
    expect(()=>loadConfig('worker',{...missing,WORKER_QUEUES:'generation'})).toThrow('INVALID_CONFIG:JEV_MODEL');
    expect(()=>loadConfig('worker',{...missing,JEV_MODEL:'bad'})).toThrow('INVALID_CONFIG:JEV_MODEL');
    expect(()=>loadConfig('worker',{...missing,TYPESAFE_API_KEY:'bad key'})).toThrow('INVALID_CONFIG:TYPESAFE_API_KEY');
  });

  it('matches aliases only inside the given catalog and preserves distinct same-name paths',()=>{
    const other:Tag={id:'commercial',path:['商业','服务','摄影']};
    const input={...article,title:'拍照',sourceTagIds:['retired','ski','ski']};
    const hits=recall(input,[photo,snow,other]);
    expect(hits.map(t=>t.id)).toEqual(['ski','commercial','photo']);
    expect(hits[0]?.fromSource).toBe(true);
    expect(recall(input,[])).toEqual([]);
    expect(recall({...input,text:'手机回收'},[{id:'used',path:['社会','环保','电子产品回收']}])[0]?.id).toBe('used');
  });

  it('only boosts text hits from a second-level source and still permits cross-topic evidence',()=>{
    const sport = {...snow,parentId:'sport'};
    const sibling:Tag={id:'cycling',parentId:'sport',path:['户外','运动','骑行']};
    const input={...article,sourceTagIds:['sport']};
    const catalog=[sport,sibling,{...photo,parentId:'art'}];
    expect(recall(input,catalog).map(t=>[t.id,t.fromSource])).toEqual([['ski',true],['photo',false]]);
    expect(recall({...input,title:'运动',topics:[],text:'冬天的故事'},catalog)).toEqual([]);
    expect(recall({...input,title:'',topics:[],text:'冬天的故事',sourceTagIds:['ski']},catalog)
      .map(t=>t.id)).toEqual(['ski']);
  });

  it('reserves candidate space for evidence and limits the first pass to eight',()=>{
    const tags:Tag[]=Array.from({length:12},(_,i)=>({id:String(i),path:['大类','子类','关键词'+i]}));
    const hits=recall({...article,sourceTagIds:tags.map(t=>t.id)},[...tags,photo]);
    expect(hits).toHaveLength(8);
    expect(hits.some(h=>h.id===photo.id)).toBe(true);
  });

  it('supports multi-label decisions, exact threshold and configurable deduplication',()=>{
    const hit=(id:string,fromSource=false):Candidate=>({id,path:['类','组',id],fromSource});
    const tags=[hit('新能源汽车',true),hit('新能源'),hit('能源'),hit('电池'),hit('保险'),hit('二手车'),hit('游戏')];
    const scores=tags.map((c,i)=>({tagId:c.id,score:[.95,1,1,1,.98,.96,.94][i]!}));
    expect(createSelector()(tags,scores)).toEqual(['新能源汽车','电池','保险']);
    expect(createSelector(.95,3)(tags,scores)).toEqual(['新能源汽车','电池','保险','二手车']);
    expect(createSelector(1)(tags,scores)).toEqual(['新能源','电池']);
  });

  it('treats weak, empty and unmatched articles distinctly without making up tags',async()=>{
    const judge=vi.fn(async()=>[{tagId:'ski',score:.1}]);
    const tagger=createClassifier('test',{judge});
    const pure=await tagger.classify({...article,text:'#滑雪[话题]# #摄影[话题]#'},[snow],signal);
    expect(pure).toEqual({scores:[],selected:[],insufficient:true});
    expect(await tagger.classify({...article,text:'#滑雪 #摄影'},[snow],signal)).toEqual(pure);
    expect(await tagger.classify(article,[],signal)).toEqual({scores:[],selected:[]});
    expect(judge).not.toHaveBeenCalled();
    expect(await tagger.classify(article,[snow],signal)).toEqual({scores:[{tagId:'ski',score:.1}],selected:[],insufficient:false});
    expect(judge).toHaveBeenCalledOnce();
  });

  it('allows each stage to be replaced independently but never accepts unknown ids',async()=>{
    const tagger=createClassifier('other',{
      recall:()=>[{...photo,fromSource:false}],
      judge:async()=>[{tagId:photo.id,score:.2}],
      select:()=>[photo.id],
    });
    expect((await tagger.classify(article,[photo,snow],signal)).selected).toEqual(['photo']);
    await expect(tagger.classify(article,[snow],signal)).rejects.toThrow('TAGGING_INVALID_CANDIDATES');
    expect(()=>validateDecision({scores:[{tagId:'new',score:1}],selected:['new']},[photo])).toThrow();
    expect(()=>validateDecision({scores:[{tagId:'photo',score:NaN}],selected:[]},[photo])).toThrow();
    expect(()=>validateDecision({scores:[],selected:['photo']},[photo])).toThrow();
    expect(()=>validateDecision({scores:[{tagId:'photo',score:1}],selected:['photo','photo']},[photo])).toThrow();
    await expect(createClassifier('broken',{judge:async()=>[]}).classify(article,[photo],signal))
      .rejects.toThrow('TAGGING_INCOMPLETE');
  });

  it('does not discard a full paragraph attached to the closing hashtag', async()=>{
    const tagger=createClassifier('test',{judge:async()=>[{tagId:snow.id,score:1}]});
    const result=await tagger.classify({...article,text:'#户外 #滑雪#今天整理了初学者如何避开雪道拥挤路段的经验。'},[snow],signal);
    expect(result.selected).toEqual([snow.id]);
  });

  it('retains matched passages and balanced context in very long transcripts',()=>{
    const input={...article,text:'开头'+'甲'.repeat(4000)+'构图🌱'+'乙'.repeat(16000)+'结尾'};
    const result=excerpt(input.text,recall(input,[photo]));
    expect(result.length).toBeLessThan(8000);
    expect(result).toContain('开头');
    expect(result).toContain('构图🌱');
    expect(result).toContain('结尾');
    expect(result).not.toMatch(/\p{Surrogate}/u);
  });

  it('uses the real Jev adapter with mocked HTTP, passes paths and returns only local IDs',async()=>{
    const model='jev-1.16.0';
    const fetchImpl=vi.fn<typeof fetch>(async()=>Response.json({model,usage:{input_tokens:10,output_tokens:5},
      answers:{t1:{type:'noul',noul:.1},t2:{type:'noul',noul:.98}}}));
    const client=createJevClient({apiKey:'test-only',model,timeoutMs:1000},{fetchImpl});
    const tagger=createClassifier('fake-http',{judge:createJevJudge(client)});
    const out=await tagger.classify({...article,text:article.text+' 13800138000 https://example.org/'},[photo,snow],signal);
    expect(out.selected).toEqual(['photo']);
    expect(fetchImpl).toHaveBeenCalledOnce();
    const request=JSON.parse(String(fetchImpl.mock.calls[0]![1]!.body));
    expect(request.questions.t2.instructions).toContain('艺术 / 创作 / 摄影');
    expect(request.state.text).not.toMatch(/13800138000|example.org/);
    expect(Object.keys(request.state)).toEqual(['title','text']);
    fetchImpl.mockImplementationOnce(async()=>Response.json({model,usage:{input_tokens:10,output_tokens:5},
      answers:{t1:{type:'noul',noul:.99}}}));
    await expect(tagger.classify(article,[photo,snow],signal)).rejects.toThrow();
  });
});
