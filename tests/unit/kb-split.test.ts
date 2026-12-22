import {describe,it,expect} from 'vitest';
import {splitKnowledgeContent} from '../../src/modules/kb/split.js';
import {snapshotForSource,kbTokenizer} from '../../src/modules/kb/profile.js';
import {config} from '../helpers.js';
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
 it('keeps a 700-character paragraph in one new chunk and honors the frozen 500-character plan',async()=>{
  const body='甲'.repeat(700);
  const rules=snapshotForSource(config(),'content_asset','markdown').rules;
  expect(rules).toMatchObject({maxChars:800,overlapChars:50});
  const current=(await splitKnowledgeContent(body,'hybrid',{tokenizer,rules})).chunks;
  const legacy=(await splitKnowledgeContent(body,'hybrid',{tokenizer,rules:{...rules,maxChars:500}})).chunks;
  expect(current.map(c=>c.charCount)).toEqual([700]);
  expect(legacy.map(c=>c.charCount)).toEqual([500,250]);
  expect(legacy.map(c=>body.slice(c.coreStart,c.coreEnd)).join('')).toBe(body);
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
  expect(chunks.map(chunk=>body.slice(chunk.coreStart,chunk.coreEnd)).join('')).toBe(body);
  expect(chunks.every(chunk=>chunk.tokenCount<=8192&&body.slice(chunk.start,chunk.end)===chunk.content)).toBe(true);
  expect(chunks.at(-1)!.embeddingText).toContain(paragraph);
 });
 it('does not treat fenced OCR as headings and retains stable image references',async()=>{
  const body='```\n# fake\n```\n\n![img](asset://images/abc.png)\n图片文字：数据库 OCR';
  const {chunks,structure}=await splitKnowledgeContent(body,'hybrid',{tokenizer});
  expect(structure!.toc).toEqual([]);expect(chunks.at(-1)!.embeddingText).toContain('asset://images/abc.png');
 });
 it('never calls an injected model tokenizer in document keyword mode',async()=>{
  const broken={...tokenizer,count(){throw new Error('TOKENIZER_CALLED');}};
  const {chunks}=await splitKnowledgeContent('保留 空格\n\nnext','keyword',{tokenizer:broken});
  expect(chunks.map(c=>c.content).join('')).toBe('保留 空格\n\nnext');
 });
 it('empty input produces no index records',async()=>{expect((await splitKnowledgeContent(' \n\t','keyword')).chunks).toEqual([]);});
});
