import { describe, expect, it } from 'vitest';
import { splitSourceSpans } from '../../src/lib/document-processing/source-spans.js';
import { digest } from '../../src/lib/crypto.js';
import type { WorldArticle } from '../../src/integrations/search-index/world.js';
import { buildChunks, indexSpec, inputHash, manifest, restore, splitMaterial, WorldConflict, worldChunkRules, worldTerms } from '../../src/modules/external-world/material.js';
import type { WorldMaterial } from '../../src/modules/external-world/provider.js';
import { planFileContent } from '../../src/modules/file-documents/content.js';

const material = (text:string):WorldMaterial=>({
  title:'型号 Ｘ７', description:'', author:'',coverUrl:'',mediaKind:'article',topics:['AI 技术'],publishedMs:0,
  parts:[{part:'body',origin:'platform',text}],accessMode:'public',
});
const header:WorldArticle = {
  id:34,article_id:17,record_kind:'head',platform:'bilibili',platform_item_id:'X7',source_url:'',
  title_raw:'型号 Ｘ７',description_raw:'',author_name:'',cover_url:'',media_kind:'article',topics_json:'["AI 技术"]',
  published_ms:0,first_seen_ms:1,last_seen_ms:2,collected_ms:2,material_state:'complete',parts_json:'[]',
  input_hash:digest('not a manifest'),active_build_id:0,index_spec:'',access_mode:'public',withdrawn_ms:0,
};

describe('world immutable material and derived index',()=>{
  it.each([{parts_json:'['},{parts_json:'[null]'},{topics_json:'{'}])('classifies corrupt metadata %j as a permanent conflict',bad=>{
    const parts=splitMaterial(17,material('原文')).map(s=>s.info);
    expect(()=>manifest({...header,parts_json:JSON.stringify(parts),...bad})).toThrow(WorldConflict);
  });

  it('rejects an unsafe block range even with a matching input hash',()=>{
    const parts=splitMaterial(17,material('甲'.repeat(4097)),Number.MAX_SAFE_INTEGER).map(s=>s.info);
    expect(()=>manifest({...header,parts_json:JSON.stringify(parts),input_hash:inputHash(header,parts)})).toThrow(WorldConflict);
  });

  it.each([
    {
      name: 'Unicode overlap and a fragment spanning two source blocks',
      text: '甲'.repeat(1949) + '🚀' + '乙'.repeat(2250),
      // UTF-16 start, core start, end, and the last source block ID.
      ranges: [[0, 0, 1951, 501], [1900, 1951, 3901, 501], [3851, 3901, 4201, 502]],
    },
    {
      name: 'a short CRLF paragraph followed by a sentence break',
      text: '开头\r\n\r\n' + '甲'.repeat(1950) + '。' + '乙'.repeat(70),
      ranges: [[0, 0, 6, 501], [0, 6, 1955, 501], [1905, 1955, 1957, 501], [1907, 1957, 2027, 501]],
    },
    {
      name: 'whitespace-only slices',
      text: '第一段\n\n' + ' '.repeat(4200) + '末',
      ranges: [[0, 0, 3, 501], [0, 3, 1953, 501], [1903, 1953, 3903, 501], [3853, 3903, 4205, 502], [4155, 4205, 4206, 502]],
    },
  ])('preserves world positions and lossless file cores for $name', async ({text, ranges}) => {
    const file = await planFileContent(text);
    const sources = splitMaterial(17, material(text), 501);
    const world = await buildChunks(header, sources, 7, 601);
    expect(file.chunks.map(c => text.slice(c.coreStart, c.coreEnd)).join('')).toBe(text);
    for (const c of file.chunks) {
      expect(c.content).toBe(text.slice(c.start, c.end));
      expect(c.contentHash).toBe(digest(c.content));
    }
    const chunks = await splitSourceSpans(text,0,text.length,worldChunkRules);
    expect(chunks.map(c=>text.slice(c.coreStart,c.coreEnd)).join('')).toBe(text);
    expect(chunks).toHaveLength(ranges.length);
    expect(world).toHaveLength(ranges.length);
    for (const [ordinal, range] of ranges.entries()) {
      const [start, coreStart, end, lastBlock] = range;
      const content = text.slice(start, end);
      const contentHash = digest(content);
      expect(chunks[ordinal]).toEqual({start, end, coreStart, coreEnd: end});
      expect(world[ordinal]).toMatchObject({
        id: 601 + ordinal, ordinal, start_utf16: start, end_utf16: end,
        first_block_id: start!>=4096 ? 502 : 501, last_block_id: lastBlock,
        fragment_hash: contentHash, body_terms: worldTerms(content),
      });
    }
  });

  it('honors Markdown sections only for files and keeps world offsets local to each part', async () => {
    expect(indexSpec).toBe(`world-2000-50-zh-icu-${process.versions.icu}-langchain-recursive-1.0.2-v1-reserved`);
    const text = '# 第一节\r\n🚀\r\n## 第二节\r\n正文';
    const file = await planFileContent(text);
    expect(file.chunks.map(c => [c.ordinal, c.start, c.coreStart, c.end])).toEqual([[0, 0, 0, 11], [1, 11, 11, 21]]);
    const item = material(text);
    item.parts.push({part: 'transcript', origin: 'asr', text: '转写'});
    const world = await buildChunks(header, splitMaterial(17, item, 501), 7, 601);
    expect(world.map(c => [c.id, c.part, c.ordinal, c.start_utf16, c.end_utf16, c.first_block_id])).toEqual([
      [601, 'body', 0, 0, 21, 501], [602, 'transcript', 0, 0, 2, 502],
    ]);
  });

  it.each([1,1999,2000,2001,4095,4096,4097,8192,50_000])('keeps %i code points and exact UTF-16 offsets',async n=>{
    const text=Array.from({length:n},(_,i)=>i%97===0?'🚀':i%937===0?'。':i%53===0?' ':'甲').join('');
    const [source]=splitMaterial(17,material(text),501);
    const {blocks,info}=source!;
    expect(blocks.length).toBe(Math.ceil(n/4096));
    expect(restore(17,info,blocks).text).toEqual(text);
    const chunks=await buildChunks(header,[source!],7,601);
    let cursor=0;
    for (const [index,c] of chunks.entries()) {
      const raw=text.slice(c.start_utf16,c.end_utf16);
      expect(c.id).toBe(601+index);
      expect(Array.from(raw).length).toBeLessThanOrEqual(2000);
      expect(Array.from(text.slice(c.start_utf16,cursor)).length).toBe(index?50:0);
      expect(c.end_utf16).toBeGreaterThan(cursor);
      expect(Buffer.from(raw).toString()).toBe(raw);
      expect(c.fragment_hash).toBe(digest(raw));
      expect(c.last_block_id-c.first_block_id).toBeLessThanOrEqual(1);
      expect(c.title_terms).toContain('x7');
      expect(c).not.toHaveProperty('raw_text');
      cursor=c.end_utf16;
    }
    expect(cursor).toBe(text.length);
  });
  it('restarts positions by material and preserves CRLF, tabs, whitespace and punctuation',async()=>{
    const item=material('  X7\r\n\t原文！  ');
    item.parts.unshift({part:'subtitle',origin:'platform',text:'字幕'});
    const sources=splitMaterial(17,item,501);
    expect(sources.map(s=>s.info.first_block_id)).toEqual([501,502]);
    expect(sources[0]!.blocks[0]!.raw_text).toBe('  X7\r\n\t原文！  ');
    expect((await buildChunks(header,sources,7,601)).map(c=>[c.part,c.start_utf16,c.ordinal])).toEqual([
      ['body',0,0],['subtitle',0,0],
    ]);
    expect(worldTerms('发球机 Ｘ７')).toContain('x7');
  });
  it('keeps a phrase across a full core boundary and stops on lease cancellation',async()=>{
    const text='甲'.repeat(1948)+'晴港车站'+'乙'.repeat(2000);
    const sources=splitMaterial(17,material(text));
    const chunks=await buildChunks(header,sources,7,601);
    expect(text.slice(chunks[1]!.start_utf16,chunks[1]!.end_utf16)).toContain('晴港车站');
    const signal=AbortSignal.abort();
    await expect(buildChunks(header,sources,7,601,signal)).rejects.toBe(signal.reason);
  });
  it('rejects empty, corrupt, duplicated or reordered material before publication',()=>{
    for (const text of ['','\t  ','坏\u0000','\ud800','\udc00']) expect(()=>splitMaterial(17,material(text))).toThrow();
    const duplicate=material('甲');
    duplicate.parts.push(...duplicate.parts);
    expect(()=>splitMaterial(17,duplicate)).toThrow();
    const [{info,blocks}]=splitMaterial(17,material('甲'.repeat(5000))) as [ReturnType<typeof splitMaterial>[number]];
    expect(()=>restore(17,info,blocks.slice(1))).toThrow();
    expect(()=>restore(17,info,[...blocks].reverse())).toThrow();
    expect(()=>restore(18,info,blocks)).toThrow();
    expect(()=>restore(17,{...info,body_hash:digest('wrong')},blocks)).toThrow();
    expect(()=>manifest(header)).toThrow();
  });
});
