import { randomInt } from 'node:crypto';
import { expect, it } from 'vitest';
import { digest } from '../../src/lib/crypto.js';
import { ManticoreClient } from '../../src/integrations/search-index/manticore.js';
import { ManticoreWorldStore, worldTables, type WorldArticle } from '../../src/integrations/search-index/world.js';

const url = process.env.TEST_MANTICORE_URL;
it.skipIf(!url)('persists source text once, scopes cleanup and denies world writes to API credentials', async () => {
  if (!url || !/^http:\/\/127\.0\.0\.1:\d+$/u.test(url)) throw Error('TEST_MANTICORE_LOOPBACK_REQUIRED');
  const api = { url, token: process.env.TEST_MANTICORE_READER! };
  const reader = new ManticoreWorldStore(api);
  const writer = new ManticoreWorldStore({ url, token: process.env.TEST_MANTICORE_WRITER! });
  const key = 2 ** 50 + randomInt(2 ** 45);
  const raw = 'X7 🚀\t定位。\r\n';
  const span = { article_id: key, part:'body', ordinal: 0, start_utf16: 0, end_utf16: raw.length };
  const block = { ...span, id:key, raw_text:raw, block_hash:digest(raw) };
  const head: WorldArticle = {
    id:key * 2, article_id:key, record_kind:'head', platform:'bilibili', platform_item_id:'BV-X7',
    title_raw:'原文标题', description_raw:'', topics_json:'[]', source_url:'https://example.org/article',
    author_name:'测试', cover_url:'', media_kind:'article', published_ms:0, first_seen_ms:1, last_seen_ms:2, collected_ms:3,
    material_state:'complete', parts_json: JSON.stringify([{part: 'body', first_block_id:key, block_count:1,
      origin: 'platform', length_utf16:raw.length, body_hash:block.block_hash}]),
    input_hash:digest('example'), active_build_id:0, index_spec:'', access_mode:'public', withdrawn_ms:0,
  };
  const chunk = { ...span, id:key, build_id:1, first_block_id:key, last_block_id:key,
    fragment_hash:block.block_hash, platform:head.platform, published_ms:0 };
  const terms = { title_terms:'标题', topic_terms:'', heading_terms:'', body_terms:'x7 定位' };

  await expect(reader.insertBlocks([block])).rejects.toThrow();
  await expect(reader.replaceArticle(head)).rejects.toThrow();
  await expect(reader.insertChunks([{ ...chunk, ...terms }])).rejects.toThrow();
  await writer.insertBlocks([block]);
  const conflict = 'X8 🚀\t定位。\r\n';
  await expect(writer.insertBlocks([{ ...block, raw_text: conflict, block_hash:digest(conflict) }])).rejects.toThrow();
  expect(await reader.readBlocks([key])).toEqual([block]);
  await writer.replaceArticle(head);
  expect(await reader.readArticles([head.id, head.id + 1])).toEqual([head]);
  await writer.insertChunks([
    { ...chunk, ...terms },
    { ...chunk, ...terms, id:key + 1, build_id:2 },
    { ...chunk, ...terms, id:key + 2, article_id:key + 1 },
  ]);
  const active = { ...head, active_build_id:2, index_spec:'test' };
  await writer.replaceArticle(active);
  await expect(writer.removeBuild(key, 2)).rejects.toThrow('WORLD_BUILD_NOT_RETIRED');
  await expect(writer.removeBuild(key, 3)).rejects.toThrow('WORLD_BUILD_NOT_RETIRED');
  await expect(writer.replaceArticle({ ...active, id:key * 2 + 1 })).rejects.toThrow('WORLD_STORE_INPUT_INVALID');
  await writer.removeBuild(key, 1);
  expect(await reader.readChunks([key, key + 1, key + 2])).toEqual([
    { ...chunk, id:key + 1, build_id:2 }, { ...chunk, id:key + 2, article_id:key + 1 },
  ]);
  const search = await new ManticoreClient(api, 'WORLD').post('search', JSON.stringify({
    table: worldTables.chunks, query:{ bool:{must:[{ equals:{ id:key + 1 } }, { match:{ body_terms:'x7' } }] } },
  }));
  expect(search).toMatchObject({ hits:{ total:1, hits:[{ _id:key + 1 }] } });
  await writer.insertWithdrawal(key, 7);
  await writer.replaceArticle(head);
  expect(await reader.readArticles([head.id, head.id + 1])).toEqual([head,
    expect.objectContaining({id:head.id + 1, article_id:key, record_kind:'withdrawn', withdrawn_ms:7})]);
  expect(await reader.readBlocks([key])).toEqual([block]);
}, 30_000);
