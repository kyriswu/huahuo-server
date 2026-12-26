import { loadConfig } from '../dist/config/config.js';
import { poolFor } from '../dist/plugins/dependencies.js';
import { ManticoreWorldStore, worldTables } from '../dist/integrations/search-index/world.js';
import { ManticoreClient } from '../dist/integrations/search-index/manticore.js';
import { ManticoreWorldRecall } from '../dist/integrations/search-index/world-recall.js';
import { WorldSearchService } from '../dist/modules/external-world/search/service.js';
import { readWorldArticle } from '../dist/modules/external-world/read.js';
import { indexSpec } from '../dist/modules/external-world/material.js';
import { planSearch } from '../dist/modules/external-world/search/policy.js';
import { platforms } from '../dist/modules/collection-config/plan.js';

const config = loadConfig('worker');
if (config.appEnv !== 'test' || !config.worldEnabled || !config.manticore) throw Error('WORLD_VERIFY_TARGET_REQUIRED');
const pool = poolFor(config);
const store = new ManticoreWorldStore(config.manticore);
const client = new ManticoreClient(config.manticore, 'WORLD');
const service = new WorldSearchService(store, new ManticoreWorldRecall(config.manticore));
const caller = { workload: 'test-world-index-check', platforms };
const counts = { articles: 0, chunks: 0, oldChunks: 0, queries: 0, hit1: 0, hit10: 0, evidence10: 0, citations: 0 };

async function count(query) {
  const result = await client.post('search', JSON.stringify({
    table: worldTables.chunks, query, limit: 0, options: { ranker: 'none', cutoff: 0, max_matches: 64 },
  }));
  if (result.timed_out !== false || result.warning || result.error || result.hits?.total_relation !== 'eq'
      || !Number.isSafeInteger(result.hits.total)) throw Error('WORLD_VERIFY_COUNT_FAILED');
  return result.hits.total;
}

// Use a fixed source excerpt as the reference, independent of the actual chunk boundaries.
async function verify(id) {
  const article = await readWorldArticle(store, id);
  if (!article || article.head.index_spec !== indexSpec || !article.head.active_build_id) throw Error('WORLD_VERIFY_HEAD');
  const part = article.parts[0];
  const excerpt = Array.from(part.text).slice(0, 48).join('').trim();
  if (!excerpt) return;
  let terms;
  try { terms = planSearch(caller, { query: excerpt }).terms; }
  catch (error) { if (error.code === 'WORLD_SEARCH_INVALID') return; throw error; }
  const query = terms.filter(t => t.length > 1).slice(0, 4).join(' ') || terms.slice(0, 4).join(' ');
  const result = await service.search(caller, { query, limit: 10, strategy: 'direct' });
  if (result.stopReason === 'index_changed') throw Error('WORLD_VERIFY_INDEX_CHANGED');
  const hits = result.items.flatMap(item => item.evidence).filter(hit => hit.rank <= 10);
  const own = hits.filter(hit => hit.citation.articleId === String(id));
  const start = part.text.indexOf(excerpt);
  counts.queries++;
  if (own.some(hit => hit.rank === 1)) counts.hit1++;
  if (own.length) counts.hit10++;
  if (own.some(({ citation: c }) => c.part === part.part && c.start <= start && c.end >= start + excerpt.length)) counts.evidence10++;
  for (const hit of hits) {
    const cited = await service.readCitation(caller, hit.citation);
    if (cited.text !== hit.text) throw Error('WORLD_VERIFY_CITATION');
    counts.citations++;
  }
}

try {
  const { rows } = await pool.query(`
    SELECT i.article_id FROM world_ingest_items i
    WHERE i.revoked_at IS NULL AND EXISTS (SELECT 1 FROM world_changes c
      WHERE c.article_id=i.article_id AND c.event_kind='content_ready')
    ORDER BY i.article_id`);
  counts.articles = rows.length;
  counts.chunks = await count({ match_all: {} });
  const previous = Number(process.argv[2]);
  if (!Number.isSafeInteger(previous) || previous < 1) throw Error('WORLD_VERIFY_BASELINE_REQUIRED');
  counts.oldChunks = await count({ range: { build_id: { lte: previous } } });
  if (counts.oldChunks) throw Error('WORLD_VERIFY_OLD_CHUNKS');
  for (const row of rows) await verify(Number(row.article_id));
  console.log(JSON.stringify(counts));
} catch (error) {
  console.error(JSON.stringify({ code: error.message.startsWith('WORLD_VERIFY_') ? error.message : 'WORLD_VERIFY_FAILED', ...counts }));
  process.exitCode = 1;
} finally {
  await pool.end();
}
