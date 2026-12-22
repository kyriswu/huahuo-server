import {describe,it,expect} from 'vitest';
import {splitKnowledgeContent} from '../../src/modules/kb/split.js';
import {snapshotForSource,kbTokenizer} from '../../src/modules/kb/profile.js';
import {config} from '../helpers.js';
import {kbImageTag} from '../../src/lib/kb-images.js';
import {digest} from '../../src/lib/crypto.js';
import {CHUNK_RULE_VERSION,splitSourceSpans} from '../../src/lib/document-processing/source-spans.js';
const tokenizer=await kbTokenizer(snapshotForSource(config(),'content_asset','markdown'));
describe('knowledge base character rules and conservative hosted-model input budget',()=>{
 it('caps persisted legacy logical batch sizes at the provider HTTP limit',()=>{
  const cfg=config();cfg.rag.embeddingBatchSize=32;
  expect(snapshotForSource(cfg,'content_asset','markdown').indexing.batchSize).toBe(20);
  cfg.rag.embeddingBatchSize=7;expect(snapshotForSource(cfg,'content_asset','markdown').indexing.batchSize).toBe(7);
 });
 it('labels conservative UTF-8 budgeting without pretending to count model tokens',async()=>{
  expect(tokenizer.model).toBe('qwen3.7-text-embedding-flash');expect(tokenizer.maxInputTokens).toBe(128000);
  expect(tokenizer.id).toBe('utf8-byte-upper-bound-v1');
  expect(await tokenizer.count('Hello world')).toBe(27);
  expect(await tokenizer.count('中文😀')).toBe(Buffer.byteLength('中文😀','utf8')+16);
 });
 it.each(['hybrid','keyword'] as const)('prefers Chinese sentence boundaries without requiring a following space in %s',async mode=>{
  const max=mode==='hybrid'?800:2000;
  const body='甲'.repeat(max-30)+'。'+'乙'.repeat(100);
  const {chunks}=await splitKnowledgeContent(body,mode,{tokenizer});
  expect(chunks[0]!.end).toBe(max-29);
  expect(chunks[0]!.content.endsWith('。')).toBe(true);
  expect(chunks.map(c=>body.slice(c.coreStart,c.coreEnd)).join('')).toBe(body);
 });
 it.each(['中文句子。'.repeat(180),'hello world! '.repeat(200),'😀中文🧑‍💻'.repeat(200),'x'.repeat(8000),'同一段。\n\n'.repeat(500),'```ts\n'+('const a=1;\n'.repeat(180))+'```','|a|b|\n|-|-|\n'+('|1|2|\n'.repeat(500))])('covers the original with exact offsets and caps in both modes',async content=>{
  for(const mode of ['hybrid','keyword'] as const){
   const {chunks}=await splitKnowledgeContent(content,mode,{tokenizer});
   expect(chunks.length).toBeGreaterThan(0);let previous=0;
   for(const c of chunks){expect(content.slice(c.start,c.end)).toBe(c.content);expect(c.charCount).toBeLessThanOrEqual(mode==='hybrid'?800:2000);expect(c.coreStart).toBe(previous);expect(c.coreEnd).toBeGreaterThan(c.coreStart);expect(c.tokenCount).toBeLessThanOrEqual(128000);previous=c.coreEnd;}
   expect(chunks.map(c=>content.slice(c.coreStart,c.coreEnd)).join('')).toBe(content);
   if(mode==='keyword')expect(chunks.every(c=>c.start===c.coreStart&&c.tokenCount===0)).toBe(true);
  }
 });
 it('keeps a 700-character paragraph in one chunk and parameterizes the same splitter for evaluation',async()=>{
  const body='甲'.repeat(700);
  const rules=snapshotForSource(config(),'content_asset','markdown').rules;
  expect(rules).toMatchObject({maxChars:800,overlapChars:50});
  const current=(await splitKnowledgeContent(body,'hybrid',{tokenizer,rules})).chunks;
  const smaller=(await splitKnowledgeContent(body,'hybrid',{tokenizer,rules:{...rules,maxChars:500}})).chunks;
  expect(current.map(c=>c.charCount)).toEqual([700]);
  expect(smaller.map(c=>c.charCount)).toEqual([500,250]);
  expect(smaller.map(c=>body.slice(c.coreStart,c.coreEnd)).join('')).toBe(body);
 });
 it('respects nested headings without duplicate cores and keeps short sections intact',async()=>{
  const body='# A\nintro\n\n## B\n'+('b'.repeat(1700))+'\n\n###### C\nshort\n';
  const {chunks,structure}=await splitKnowledgeContent(body,'hybrid',{tokenizer});
  expect(structure!.toc[0]!.children[0]!.children[0]!.level).toBe(6);
  expect(chunks.map(c=>body.slice(c.coreStart,c.coreEnd)).join('')).toBe(body);
  expect(chunks.find(c=>c.content.includes('short'))!.content).toBe('###### C\nshort\n');
  expect(chunks.some(c=>c.start<c.coreStart)).toBe(true);
 });
 it('keeps long Markdown headings and original offsets within the stored embedding budget',async()=>{
  const heading='标题'.repeat(1500);
  const paragraph='索引回归引用：海棠计划每周四提交。';
  const body=`# ${heading}\n\n${paragraph}`;
  const {chunks,structure}=await splitKnowledgeContent(body,'hybrid',{tokenizer});
  expect(structure!.toc[0]!.title).toBe(heading);
  expect(chunks.map(chunk=>body.slice(chunk.coreStart,chunk.coreEnd)).join('').replace(/^\s*/u,'')).toBe(body.slice(2));
  expect(chunks.every(chunk=>chunk.tokenCount<=8192&&body.slice(chunk.start,chunk.end)===chunk.content)).toBe(true);
  expect(chunks.at(-1)!.embeddingText).toContain(paragraph);
 });
 it('does not treat fenced OCR as headings and only removes transport references from model input',async()=>{
  const body='```\n# fake\n```\n\n![img](asset://images/abc.png)\n图片文字：数据库 OCR';
  const {chunks,structure}=await splitKnowledgeContent(body,'hybrid',{tokenizer});
  expect(structure!.toc).toEqual([]);expect(chunks.at(-1)!.content).toContain('asset://images/abc.png');
  expect(chunks.at(-1)!.embeddingText).not.toContain('asset://images/abc.png');
  expect(chunks.at(-1)!.embeddingText).toContain('数据库 OCR');
 });
 it('never calls an injected model tokenizer in document keyword mode',async()=>{
  const broken={...tokenizer,count(){throw new Error('TOKENIZER_CALLED');}};
  const {chunks}=await splitKnowledgeContent('保留 空格\n\nnext','keyword',{tokenizer:broken});
  expect(chunks.map(c=>c.content).join('')).toBe('保留 空格\n\nnext');
 });
 it('empty input produces no index records',async()=>{expect((await splitKnowledgeContent(' \n\t','keyword')).chunks).toEqual([]);});
 it('consolidates related short paragraphs and keeps explicitly marked answers with their questions',async()=>{
  const body=Array.from({length:8},(_,i)=>'青桐港第'+i+'份。'+'计划说明'.repeat(23)).join('\n\n');
  expect((await splitKnowledgeContent(body,'hybrid',{tokenizer})).chunks).toHaveLength(2);
  const qa='问：A17 完成质检的时间？\n\n答：周四下午六点。\n\n问：B32 谁负责？\n\n答：陈工。';
  const {chunks}=await splitKnowledgeContent(qa,'hybrid',{tokenizer});
  expect(chunks.map(c=>c.content)).toEqual([
    '问：A17 完成质检的时间？\n\n答：周四下午六点。\n\n','问：B32 谁负责？\n\n答：陈工。',
  ]);
 });
 it('adds a real table header to each row projection while hashing the exact model and sparse inputs',async()=>{
  const body=['| 门店 | 退货净额 |','| -- | -- |',...Array.from({length:120},(_,i)=>'| 鹤林'+i+'店 | 2987 元 |')].join('\n');
  const {chunks}=await splitKnowledgeContent(body,'hybrid',{tokenizer});
  expect(chunks.length).toBeGreaterThan(2);
  for(const chunk of chunks){
    expect(chunk.embeddingText).toContain('退货净额');
    expect(chunk.sparseText).toContain('退货净额');
    expect(chunk.inputHash).toBe(digest(JSON.stringify([chunk.embeddingText,chunk.sparseText])));
    expect(chunk.content).toBe(body.slice(chunk.start,chunk.end));
  }
 });
 it('isolates each interpreted photo, preserves original tags, and strips UUIDs only from index inputs',async()=>{
  const id1='a0000000-0000-4000-8000-000000000001',id2='a0000000-0000-4000-8000-000000000002';
  const body=kbImageTag(id1,'')+'\n\n发票校验 K81Z。\n\n'+kbImageTag(id2,'')+'\n\n月报会员 712。';
  const {chunks}=await splitKnowledgeContent(body,'hybrid',{tokenizer,assetKind:'image'});
  expect(chunks).toHaveLength(2);
  expect(chunks[0]!.content).toContain(id1);
  expect(chunks[0]!.embeddingText).toContain('K81Z');
  expect(chunks[1]!.embeddingText).toContain('712');
  expect(chunks[0]!.embeddingText).not.toContain('712');
  expect(chunks.every(c=>!c.embeddingText.includes('KBIMAGE')&&!c.sparseText.includes(id1))).toBe(true);
  expect(await splitKnowledgeContent(kbImageTag(id1,''),'hybrid',{tokenizer,assetKind:'image'})).toMatchObject({chunks:[],emptyReason:'no_model_input'});
 });
 it('never indexes a partial transport address, including tails spanning multiple slices',async()=>{
  const body='查看 https://example.test/'+ 'q'.repeat(2000)+' ，替代地点为烟石仓库。';
  const {chunks}=await splitKnowledgeContent(body,'hybrid',{tokenizer});
  expect(chunks.map(c=>c.embeddingText).join(' ')).toContain('烟石仓库');
  expect(chunks.every(c=>!c.embeddingText.includes('qq')&&!c.sparseText.includes('qq'))).toBe(true);
 });
 it('reconstructs entire source ranges including trim boundaries, astral code points and long whitespace',async()=>{
  const input=['甲'+'😀'.repeat(801),'重复文。\r\n\r\n'.repeat(702),'\r\n'.repeat(2800),'a'.repeat(799)+'\r\n'+'😃'.repeat(820),' \t '+'文'.repeat(6800)+'\t ','中😀a文\t。\n'.repeat(1102)];
  for(const [maxChars,overlapChars] of [[800,50],[2000,50],[2000,0]] as const){
   for(const source of input){
    const spans=await splitSourceSpans(source,0,source.length,{maxChars,overlapChars,version:CHUNK_RULE_VERSION});
    let cursor=0;
    for(const span of spans){
     expect(span.coreStart).toBe(cursor);
     const original=source.slice(span.start,span.end);
     expect(Buffer.from(original,'utf8').toString('utf8')).toBe(original);
     expect(Array.from(source.slice(span.start,span.end)).length).toBeLessThanOrEqual(maxChars);
     expect(Array.from(source.slice(span.start,span.coreStart)).length).toBeLessThanOrEqual(overlapChars);
     cursor=span.coreEnd;
    }
    expect(spans.map(c=>source.slice(c.coreStart,c.coreEnd)).join('')).toBe(source);
   }
  }
 });
});
