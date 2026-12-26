import { parseArgs } from 'node:util';
import { loadConfig } from '../dist/config/config.js';
import { ManticoreWorldStore } from '../dist/integrations/search-index/world.js';
import { indexSpec } from '../dist/modules/external-world/material.js';
import { requestRebuild } from '../dist/modules/external-world/ledger.js';
import { visibleHeads } from '../dist/modules/external-world/read.js';
import { poolFor } from '../dist/plugins/dependencies.js';

// Explicit maintenance only. The normal worker verifies the original blocks,
// publishes a new build and retires its predecessor under the article lease.
const { values: { apply } } = parseArgs({ options: { apply: { type: 'boolean' } } });
const config = loadConfig('worker');
if (!['test', 'development'].includes(config.appEnv) || !config.worldEnabled || !config.manticore) {
  throw Error('WORLD_REBUILD_TARGET_REQUIRED');
}
const pool = poolFor(config);
const store = new ManticoreWorldStore(config.manticore);
const report = { spec: indexSpec, apply: !!apply, current: 0, pending: 0, queued: 0, retiring: 0, blocked: 0 };
try {
  let after = 0;
  for (;;) {
    const { rows } = await pool.query(`
      SELECT i.article_id, i.input_hash, i.next_action, i.pending_plan->>'stage' AS stage
      FROM world_ingest_items i
      WHERE i.article_id > $1 AND i.revoked_at IS NULL
        AND EXISTS (SELECT 1 FROM world_changes c
          WHERE c.article_id = i.article_id AND c.event_kind = 'content_ready')
      ORDER BY i.article_id LIMIT 50`, [after]);
    if (!rows.length) break;
    const heads = await visibleHeads(store, rows.map(row => Number(row.article_id)));
    for (const row of rows) {
      const id = Number(row.article_id);
      const head = heads.get(id);
      if (row.stage === 'cleanup') report.retiring++;
      if (row.next_action === 'blocked') report.blocked++;
      if (!head || head.material_state !== 'complete' || head.input_hash !== row.input_hash) {
        throw Error('WORLD_REBUILD_SOURCE_MISMATCH');
      }
      if (head.index_spec === indexSpec && head.active_build_id) {
        report.current++;
      } else {
        report.pending++;
        if (apply && row.next_action === 'idle' && await requestRebuild(pool, id)) report.queued++;
      }
      after = id;
    }
  }
  console.log(JSON.stringify(report));
} catch (error) {
  const code = error.message === 'WORLD_REBUILD_SOURCE_MISMATCH' ? error.message : 'WORLD_REBUILD_FAILED';
  console.error(JSON.stringify({ code, ...report }));
  process.exitCode = 1;
} finally {
  await pool.end();
}
