import { expect, it, vi } from 'vitest';
import type { WorldArticle, WorldStore } from '../../src/integrations/search-index/world.js';
import { digest } from '../../src/lib/crypto.js';
import { inputHash, splitMaterial, WorldConflict } from '../../src/modules/external-world/material.js';
import { readWorldArticle, readWorldCitation, readWorldFragment } from '../../src/modules/external-world/read.js';

// The first block ends with a surrogate pair. The citation spans both original blocks.
const raw = '甲'.repeat(4095) + '😀落点\r\n';
const expected = '甲😀落点';
const citation = {articleId:'17', part:'subtitle', start:4094, end:4099, hash:digest(expected)};

function fixture() {
  const [source] = splitMaterial(17, {
    title:'测试', description:'', topics:[], mediaKind:'video', author:'', coverUrl:'',
    accessMode:'public', publishedMs:0, parts:[{part:'subtitle', origin:'platform', text:raw}],
  },501);
  const fields = {title_raw:'测试', description_raw:'', topics_json:'[]'};
  const parts = [source!.info];
  const head:WorldArticle = {
    ...fields, id:34, article_id:17, record_kind:'head', platform:'bilibili', platform_item_id:'BV-X7',
    source_url:'https://example.org/video', author_name:'', cover_url:'', media_kind:'video',
    published_ms:0, first_seen_ms:1, last_seen_ms:1, collected_ms:1, material_state:'complete',
    parts_json:JSON.stringify(parts), input_hash:inputHash(fields,parts), active_build_id:7,
    index_spec:'test', access_mode:'public', withdrawn_ms:0,
  };
  const hit = {
    id:601, article_id:17, build_id:7, ordinal:3, part:citation.part, first_block_id:501,
    last_block_id:502, start_utf16:citation.start, end_utf16:citation.end, fragment_hash:citation.hash,
    platform:head.platform, published_ms:0,
  };
  const marker:WorldArticle = {...head, id:35, record_kind:'withdrawn', withdrawn_ms:4};
  const store = {
    readArticles:vi.fn(async () => [head]),
    readBlocks:vi.fn(async () => source!.blocks),
    readChunks:vi.fn(async () => [hit]),
    insertBlocks:vi.fn(), insertChunks:vi.fn(), replaceArticle:vi.fn(), insertWithdrawal:vi.fn(), removeBuild:vi.fn(),
  } satisfies WorldStore;
  return {head,marker,store,source:source!,hit};
}

it('reopens the original cross-block quote after the old build has been deleted', async () => {
  const {head,store} = fixture();
  const original = await readWorldFragment(store,601);
  expect(original).toEqual({...citation,text:expected});
  head.active_build_id = 8;
  store.readChunks.mockResolvedValue([]);
  expect(await readWorldFragment(store,601)).toBeUndefined();
  store.readChunks.mockClear();
  const stale = {...original!,text:'ignored'};
  expect(await readWorldCitation(store,stale)).toEqual(original);
  head.active_build_id = 0;
  expect(await readWorldCitation(store,citation)).toEqual(original);
  expect(store.readChunks).not.toHaveBeenCalled();
  expect(store.readBlocks).toHaveBeenCalledWith([501,502],undefined);
});

it('rejects both halves of a split surrogate even when the supplied digest matches the replacement character', async () => {
  const {store,hit} = fixture();
  for (const [start,end] of [[4095,4096],[4096,4097]] as const) {
    const hash = digest('\uFFFD');
    await expect(readWorldCitation(store,{...citation,start,end,hash})).rejects.toThrow(WorldConflict);
    store.readChunks.mockResolvedValue([{...hit,start_utf16:start,end_utf16:end,fragment_hash:hash}]);
    await expect(readWorldFragment(store,601)).rejects.toThrow(WorldConflict);
  }
});

it('detects a changed hash, invalid coordinates, wrong part or omitted block', async () => {
  const {store,source} = fixture();
  for (const patch of [
    {hash:digest('其他')}, {articleId:'017'}, {articleId:String(2 ** 52)}, {part:'body'},
    {start:-1}, {start:4094.5}, {end:citation.start}, {end:raw.length + 1,hash:digest(raw.slice(citation.start))},
  ]) {
    await expect(readWorldCitation(store,{...citation,...patch})).rejects.toThrow(WorldConflict);
  }
  store.readBlocks.mockResolvedValue([source.blocks[0]!]);
  await expect(readWorldCitation(store,citation)).rejects.toThrow(WorldConflict);
});

it('honors a withdrawal before reading blocks and repeats the visibility check after loading them', async () => {
  const {store,head,marker} = fixture();
  store.readArticles.mockResolvedValue([head,marker]);
  expect(await readWorldCitation(store,citation)).toBeUndefined();
  expect(store.readBlocks).not.toHaveBeenCalled();
  store.readArticles.mockResolvedValueOnce([head]);
  expect(await readWorldCitation(store,citation)).toBeUndefined();
  expect(store.readBlocks).toHaveBeenCalledOnce();
});

it('rejects impossible quotes from the manifest before fetching any blocks', async () => {
  const {store} = fixture();
  for (const change of [{part:'transcript'},{end:raw.length+1}]) {
    await expect(readWorldCitation(store,{...citation,...change})).rejects.toThrow('WORLD_CITATION_MISMATCH');
  }
  expect(store.readBlocks).not.toHaveBeenCalled();
});

it('checks the entire cited part, skipping other parts and ignoring index rotation', async () => {
  const {store,head,source} = fixture();
  const parts = [{...source.info,part:'body' as const,first_block_id:499},source.info];
  head.parts_json = JSON.stringify(parts);
  head.input_hash = inputHash(head,parts);
  store.readArticles.mockResolvedValueOnce([head]).mockResolvedValue([{...head,active_build_id:8}]);
  const quote = {...citation,start:0,end:1,hash:digest('甲')};
  expect(await readWorldCitation(store,quote)).toEqual({...quote,text:'甲'});
  expect(store.readBlocks).toHaveBeenCalledOnce();
  expect(store.readBlocks).toHaveBeenCalledWith([501,502],undefined);
  // A self-consistent but altered second block must still violate the part digest.
  const last = source.blocks[1]!;
  const raw_text = last.raw_text.replace('落','错');
  store.readBlocks.mockResolvedValue([source.blocks[0]!,{...last,raw_text,block_hash:digest(raw_text)}]);
  await expect(readWorldCitation(store,quote)).rejects.toThrow('WORLD_INTEGRITY_MISMATCH');
});

it.each([{platform:'douyin'},{published_ms:42}])('skips a mismatched single hit %j before reading blocks',async patch=>{
  const {store,hit} = fixture();
  store.readChunks.mockResolvedValue([{...hit,...patch}]);
  expect(await readWorldFragment(store,hit.id)).toBeUndefined();
  expect(store.readBlocks).not.toHaveBeenCalled();
});

it.each(['article','citation','fragment'])('rechecks source identity before returning %s data',async mode=>{
  const {store,head,hit} = fixture();
  store.readArticles.mockResolvedValueOnce([head]).mockResolvedValue([{...head,platform_item_id:'BV-Other'}]);
  const answer = mode==='article' ? readWorldArticle(store,17) :
    mode==='citation' ? readWorldCitation(store,citation) : readWorldFragment(store,hit.id);
  expect(await answer).toBeUndefined();
});

it('preserves source citations spanning more than one search window',async ()=>{
  const {store} = fixture();
  const full = {...citation,start:0,end:raw.length,hash:digest(raw)};
  expect(await readWorldCitation(store,full)).toEqual({...full,text:raw});
});

it('checks withdrawal before classifying missing source blocks as corruption', async () => {
  const {store,head,marker,hit} = fixture();
  store.readArticles.mockResolvedValueOnce([head]).mockResolvedValue([head,marker]);
  store.readBlocks.mockResolvedValue([]);
  expect(await readWorldFragment(store,hit.id)).toBeUndefined();
  store.readArticles.mockResolvedValueOnce([head]);
  expect(await readWorldCitation(store,citation)).toBeUndefined();
});
