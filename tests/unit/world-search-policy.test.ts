import { expect, it } from 'vitest';
import { checkCitation, planSearch } from '../../src/modules/external-world/search/policy.js';
import { caller, worldCorpus } from '../world-search-fixture.js';
import { digest } from '../../src/lib/crypto.js';

it('normalizes like the writer, strips syntax, deduplicates and freezes the authorized scope', () => {
  const plan = planSearch({...caller, platforms:['douyin']}, {
    query:'  Ｘ７ | (x7) @title "网球" * 如何？ ', platforms:['bilibili','douyin'], publishedFromMs:0,
  });
  expect(plan).toMatchObject({terms:['x7','title','网球'], platforms:['douyin'], limit:5, publishedFromMs:0});
  expect(Object.isFrozen(plan.terms) && Object.isFrozen(plan.platforms)).toBe(true);
  expect(planSearch({...caller,platforms:[]},{query:'网球'}).platforms).toEqual([]);
  const many = planSearch(caller,{query:'甲 乙 ' + Array.from({length:30}, (_,i) => 'x'+i).join(' ')});
  expect(many.terms).toHaveLength(24);
  expect(many.terms[0]).toBe('x0');
});

it('rejects coercion, unknown filters, empty tokens, invalid dates and unimplemented strategies', () => {
  for (const patch of [{query:1},{query:' '},{query:'*|()?'},{query:'如何'},{query:'甲'.repeat(513)},
    {query:'甲\u0000'},{query:'\ud800'},{platforms:[]},{platforms:['other']},{platforms:['douyin','douyin']},
    {publishedFromMs:1,publishedBeforeMs:1},{publishedFromMs:-1},{publishedBeforeMs:2**54},
    {limit:11},{limit:'1'},{limit:1.5},{table:'other'},{mode:'hybrid'},{strategy:'unknown'},{maxHops:2}]) {
    expect(() => planSearch(caller,{query:'x7',...patch})).toThrow('WORLD_SEARCH_INVALID');
  }
  expect(() => planSearch({...caller,workload:''},{query:'x7'})).toThrow('FORBIDDEN');
});

it('uses production chunks as the reference corpus and checks durable citation coordinates', async () => {
  const corpus = await worldCorpus(0);
  expect(corpus).toHaveLength(6);
  for (const {head, chunks, blocks} of corpus) {
    const text = blocks[0]!.raw_text;
    const citation = {articleId:String(head.article_id),part:'body',start:0,end:text.length,hash:chunks[0]!.fragment_hash};
    expect(checkCitation(citation).hash).toBe(digest(text));
    for (const patch of [{end:0},{start:-1},{part:'title'},{articleId:'01'},{hash:'bad'},{id:1}]) {
      expect(() => checkCitation({...citation,...patch})).toThrow('WORLD_SEARCH_INVALID');
    }
  }
});
