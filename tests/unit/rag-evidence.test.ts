import {expect,it} from 'vitest';
import {kbImageTag} from '../../src/lib/kb-images.js';
import {digest} from '../../src/lib/crypto.js';
import {splitKnowledgeContent} from '../../src/modules/kb/split.js';
import {kbTokenizer,snapshotForSource} from '../../src/modules/kb/profile.js';
import type {KbPublishedBuild} from '../../src/modules/kb/read.js';
import {readQueryExcerpts,type RankedCandidate} from '../../src/modules/rag/query-evidence.js';
import {defaultRagQueryLimits,RagRequestBudget} from '../../src/modules/rag/query-budget.js';
import {config} from '../helpers.js';

const settings=config(),tokenizer=await kbTokenizer(snapshotForSource(settings,'content_asset','markdown'));
async function excerpts(source:string,assetKind:'image'|'link'){
 const {chunks}=await splitKnowledgeContent(source,'hybrid',{tokenizer,assetKind});
 const build:KbPublishedBuild={id:'build',source_type:'content_asset',source_id:'asset',source_revision:'revision',
   content_hash:digest(source),chunk_count:chunks.length,asset_kind:assetKind,source_body:source};
 const candidates:RankedCandidate[]=chunks.map((chunk,i)=>({build,row:{point_id:String(i),ordinal:i,
   source_start:chunk.start,source_end:chunk.end,content_hash:chunk.contentHash},hit:{chunkKey:String(i),score:1}}));
 const budget=new RagRequestBudget(performance.now(),defaultRagQueryLimits,undefined,new AbortController().signal);
 try{return await readQueryExcerpts(candidates,'chunk',true,settings,budget,async()=>[build],read=>read());}
 finally{budget.dispose();}
}
it('associates a later interpretation excerpt with its originating photo even outside the tag range',async()=>{
 const first='a0000000-0000-4000-8000-000000000001',second='a0000000-0000-4000-8000-000000000002';
 const source=kbImageTag(first,'')+'\n\n'+'星桥发票金额和税号。'.repeat(190)+'校验码 K81Z。\n\n'
  +kbImageTag(second,'')+'\n\n'+'电商月报会员数。'.repeat(180)+'末尾会员 712。';
 const results=await excerpts(source,'image');
 const a=results.find(row=>row.content.includes('K81Z'));
 const b=results.find(row=>row.content.includes('712'));
 expect(a?.content).not.toContain('<KBIMAGE');
 expect(a?.images.map(image=>image.resourceId)).toEqual([first]);
 expect(b?.images.map(image=>image.resourceId)).toEqual([second]);
 expect(b?.content).not.toContain(first);
});
it('returns a table header as a separate exact range when later row evidence does not contain it',async()=>{
 const source=['| 店铺 | 退货净额 |','| -- | -- |',...Array.from({length:140},(_,i)=>'| 门店'+i+' | 5000 元 |')].join('\n');
 const rows=await excerpts(source,'link');
 const tail=rows.at(-1)!;
 expect(tail.content).not.toContain('退货净额');
 expect(tail.context?.content).toContain('退货净额');
 const context=tail.context!;
 expect(context.content).toBe(source.slice(context.sourceStart,context.sourceEnd));
 expect(tail.content).toBe(source.slice(tail.row.source_start,tail.row.source_end));
});
