import { describe, expect, it } from 'vitest';
import { digest } from '../../src/lib/crypto.js';
import type { WorldArticle } from '../../src/integrations/search-index/world.js';
import { buildChunks, manifest, restore, splitMaterial, worldTerms } from '../../src/modules/external-world/material.js';
import type { WorldMaterial } from '../../src/modules/external-world/provider.js';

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
  it.each([1,1999,2000,2001,4095,4096,4097,8192,50_000])('keeps %i code points and exact UTF-16 offsets',n=>{
    const text=Array.from({length:n},(_,i)=>i%97===0?'🚀':i%937===0?'。':i%53===0?' ':'甲').join('');
    const [source]=splitMaterial(17,material(text),501);
    const {blocks,info}=source!;
    expect(blocks.length).toBe(Math.ceil(n/4096));
    expect(restore(17,info,blocks).text).toEqual(text);
    const chunks=buildChunks(header,[source!],7,601);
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
  it('restarts positions by material and preserves CRLF, tabs, whitespace and punctuation',()=>{
    const item=material('  X7\r\n\t原文！  ');
    item.parts.unshift({part:'subtitle',origin:'platform',text:'字幕'});
    const sources=splitMaterial(17,item,501);
    expect(sources.map(s=>s.info.first_block_id)).toEqual([501,502]);
    expect(sources[0]!.blocks[0]!.raw_text).toBe('  X7\r\n\t原文！  ');
    expect(buildChunks(header,sources,7,601).map(c=>[c.part,c.start_utf16,c.ordinal])).toEqual([
      ['body',0,0],['subtitle',0,0],
    ]);
    expect(worldTerms('发球机 Ｘ７')).toContain('x7');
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
