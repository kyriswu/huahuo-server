import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/config.js';
import { migrate } from '../../src/db/migrate.js';
import { poolFor } from '../../src/plugins/dependencies.js';

function isolated(role: 'migration' | 'scheduler' | 'worker' | 'admin' | 'api') {
  const url = new URL(process.env[`TEST_DATABASE_${role.toUpperCase()}_URL`] ?? '');
  if (url.hostname !== '127.0.0.1' || !url.port || url.search || url.hash
    || url.username !== `huahuo_${role === 'migration' ? 'migrator' : role}`
    || !/^\/huahuo_test_[a-z0-9_]+$/.test(url.pathname)) throw new Error('ISOLATED_TEST_DATABASE_REQUIRED');
  return loadConfig('migrate', { APP_ENV: 'test', DATABASE_URL: url.href });
}

const config = isolated('migration');
const owner = poolFor(config);
const scheduler = poolFor(isolated('scheduler'));
const worker = poolFor(isolated('worker'));
const admin = poolFor(isolated('admin'));
const api = poolFor(isolated('api'));
const denied = { code: '42501' };

beforeAll(() => migrate(config), 20000);
afterAll(async () => { await Promise.all([owner, scheduler, worker, admin, api].map(pool => pool.end())); });

describe('world ingestion tables and runtime grants', () => {
  it('restricts shared cooldowns and audio handoff writes to workers', async () => {
    await scheduler.query('SELECT platform,asr_required FROM world_ingest_items LIMIT 0');
    await scheduler.query('SELECT route,retry_at FROM world_provider_backoff LIMIT 0');
    await expect(scheduler.query('UPDATE world_ingest_items SET asr_required=true WHERE false')).rejects.toMatchObject(denied);
    await expect(scheduler.query('DELETE FROM world_provider_backoff WHERE false')).rejects.toMatchObject(denied);
    for (const role of [api,admin]) {
      await expect(role.query('SELECT * FROM world_provider_backoff LIMIT 0')).rejects.toMatchObject(denied);
    }
    const route = randomUUID();
    await worker.query('INSERT INTO world_provider_backoff VALUES ($1,1,now(),now())',[route]);
    expect((await worker.query('DELETE FROM world_provider_backoff WHERE route=$1',[route])).rowCount).toBe(1);
  });

  it('keeps configuration read-only for collection roles and exposes only the public event stream to API', async () => {
    for (const role of [scheduler, worker]) {
      await role.query('SELECT enabled, daily_minutes, platforms, updated_at FROM collection_config WHERE singleton');
      await role.query('SELECT c.platform, c.tag_id, c.item_count, t.parent_id, t.name, t.enabled FROM collection_topics c JOIN system_tags t ON t.id = c.tag_id');
      await expect(role.query('UPDATE collection_config SET enabled=true WHERE false')).rejects.toMatchObject(denied);
      await expect(role.query('DELETE FROM collection_topics WHERE false')).rejects.toMatchObject(denied);
      await expect(role.query('SELECT updated_by FROM collection_config')).rejects.toMatchObject(denied);
    }
    await api.query('SELECT cursor_id, event_kind, article_id FROM world_changes ORDER BY cursor_id LIMIT 1');
    for (const table of ['world_sources', 'world_ingest_items', 'world_counters', 'world_changes']) {
      await expect(admin.query(`SELECT * FROM ${table} LIMIT 0`)).rejects.toMatchObject(denied);
      if (table !== 'world_changes') await expect(api.query(`SELECT * FROM ${table} LIMIT 0`)).rejects.toMatchObject(denied);
      for (const role of [scheduler, worker, api, admin]) {
        await expect(role.query(`DELETE FROM ${table} WHERE false`)).rejects.toMatchObject(denied);
      }
    }
    await expect(api.query('INSERT INTO world_changes DEFAULT VALUES')).rejects.toMatchObject(denied);
    await expect(worker.query('UPDATE world_changes SET event_kind=event_kind WHERE false')).rejects.toMatchObject(denied);
    await expect(worker.query('UPDATE world_ingest_items SET source_key=source_key WHERE false')).rejects.toMatchObject(denied);
    await expect(scheduler.query('SELECT pending_plan FROM world_ingest_items')).rejects.toMatchObject(denied);
    await expect(scheduler.query('UPDATE world_ingest_items SET attempts=0 WHERE false')).rejects.toMatchObject(denied);
  });

  it('runs a discovery, lease, event and rollback with the actual scheduler and worker logins', async () => {
    const key = randomUUID();
    const tx = await worker.connect();
    try {
      const result = await scheduler.query(`INSERT INTO world_sources(source_key, platform)
        VALUES ($1, 'bilibili') RETURNING enabled, scan_state`, [key]);
      expect(result.rows).toEqual([{ enabled: false, scan_state: {} }]);
      await scheduler.query('UPDATE world_sources SET enabled=true WHERE source_key=$1', [key]);
      await scheduler.query(`SELECT article_id, source_keys FROM world_ingest_items WHERE next_action NOT IN ('blocked','idle')
        AND due_at<=now() AND (lease_until IS NULL OR lease_until<now()) ORDER BY due_at,article_id LIMIT 1`);
      await tx.query('BEGIN');
      const source = await tx.query(`UPDATE world_sources SET lease_token=gen_random_uuid(), lease_until=now()+interval '1 minute'
        WHERE source_key=$1 AND enabled AND lease_token IS NULL RETURNING lease_token`, [key]);
      const discover = () => tx.query(`INSERT INTO world_ingest_items(platform,platform_item_id,source_key,source_keys,source_url)
        VALUES ('bilibili',$1,$1,ARRAY[$1::text],'https://example.org/item')
        ON CONFLICT (platform,platform_item_id) DO UPDATE SET last_seen_at=EXCLUDED.last_seen_at,
          source_keys=EXCLUDED.source_keys
        RETURNING article_id,next_action,source_keys`, [key]);
      const item = (await discover()).rows[0];
      expect(item.next_action).toBe('fetch');
      expect((await tx.query(`UPDATE world_sources SET scan_state='{"next_page":2}', lease_token=NULL, lease_until=NULL
        WHERE source_key=$1 AND lease_token=$2`, [key, source.rows[0].lease_token])).rowCount).toBe(1);
      await tx.query(`UPDATE world_ingest_items SET next_action='save', pending_plan='{"stage":"save"}',
        lease_token=gen_random_uuid(), lease_until=now()+interval '1 minute' WHERE article_id=$1`, [item.article_id]);
      expect((await discover()).rows).toEqual([{ article_id: item.article_id, next_action: 'save', source_keys:[key] }]);
      const events = await tx.query(`WITH allocated AS (
          UPDATE world_counters SET last_value=last_value+1 WHERE counter_key='change' RETURNING last_value
        ) INSERT INTO world_changes(cursor_id, article_id, event_kind)
          SELECT last_value, $1, 'article_collected' FROM allocated RETURNING cursor_id`, [item.article_id]);
      expect(Number(events.rows[0].cursor_id)).toBeGreaterThan(0);
      await expect(tx.query(`INSERT INTO world_changes(cursor_id, article_id, event_kind)
        VALUES ($1, $2, 'article_collected')`, [Number(events.rows[0].cursor_id) + 1, item.article_id]))
        .rejects.toMatchObject({ code: '23505', constraint: 'world_changes_article_id_event_kind_key' });
    } finally {
      await tx.query('ROLLBACK');
      tx.release();
      await owner.query('DELETE FROM world_sources WHERE source_key=$1', [key]);
    }
    expect((await owner.query('SELECT 1 FROM world_ingest_items WHERE source_key=$1', [key])).rows).toEqual([]);
    expect((await owner.query('SELECT 1 FROM world_sources WHERE source_key=$1', [key])).rows).toEqual([]);
  });

  it('enforces safe numeric allocation, paired leases and due-scan indexes', async () => {
    const sequence = await owner.query(`SELECT seqmax FROM pg_sequence
      WHERE seqrelid = pg_get_serial_sequence('public.world_ingest_items','article_id')::regclass`);
    expect(sequence.rows[0].seqmax).toBe('4503599627370495');
    const indexes = await owner.query(`SELECT indexname, indexdef FROM pg_indexes
      WHERE schemaname='public' AND indexname IN ('world_sources_due','world_ingest_ready') ORDER BY indexname`);
    expect(indexes.rows.map(row => row.indexdef)).toEqual([
      expect.stringContaining('(due_at, article_id) WHERE'), expect.stringContaining('(next_run_at, source_key) WHERE enabled'),
    ]);
    const tx = await owner.connect();
    try {
      await tx.query('BEGIN');
      for (const sql of [
        "INSERT INTO world_sources(source_key,platform,lease_token) VALUES (gen_random_uuid(),'bilibili',gen_random_uuid())",
        `INSERT INTO world_ingest_items(platform,platform_item_id,source_key,source_url,lease_until)
          VALUES ('bilibili',gen_random_uuid(),'fixture','https://example.org/',now())`,
        "UPDATE world_counters SET last_value=9007199254740992 WHERE counter_key='build'",
        "INSERT INTO world_changes(cursor_id,article_id,event_kind) VALUES (0,1,'article_collected')",
      ]) {
        await tx.query('SAVEPOINT invalid_input');
        await expect(tx.query(sql)).rejects.toMatchObject({ code: '23514' });
        await tx.query('ROLLBACK TO SAVEPOINT invalid_input');
      }
    } finally {
      await tx.query('ROLLBACK');
      tx.release();
    }
  });
});
