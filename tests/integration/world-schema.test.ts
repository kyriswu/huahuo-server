import { execFileSync } from 'node:child_process';
import { readFile, realpath } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/config.js';
import { migrate } from '../../src/db/migrate.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { callCleaner, cleanExpiredProviderCalls, callCutoff } from '../../src/modules/data-providers/call-ledger.js';
import { callReport } from '../../src/modules/data-providers/call-report.js';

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
  it('keeps the six-month boundary day, hides expired calls immediately and purges in bounded batches',async()=>{
    const path='/api/fixture/retention';
    try {
      // 1,001 expired rows, one exactly at the cutoff and one just after it.
      await owner.query(`INSERT INTO provider_calls(started_at,module,provider,platform,capability,label,method,path,currency,cny_rate,reason)
        SELECT ${callCutoff} + i*interval '1 millisecond','collection','tikhub','douyin','search','测试','POST',$1,'USD',7,'regular'
        FROM generate_series(-1001,1) AS i`,[path]);
      const report=await callReport(admin,{from:'2020-01-01',to:'2099-12-31',path});
      expect(report.totals).toMatchObject({calls:2,unknown:2,estimatedCny:null});
      const clean=callCleaner(worker);
      const lock=await owner.connect();
      try {
        await lock.query('BEGIN');
        await lock.query('SELECT id FROM provider_calls WHERE path=$1 ORDER BY started_at LIMIT 1 FOR UPDATE',[path]);
        expect(await cleanExpiredProviderCalls(worker)).toBe(1000);
        await clean();
        expect((await lock.query('SELECT id FROM provider_calls WHERE path=$1',[path])).rowCount).toBe(3);
      } finally {await lock.query('ROLLBACK');lock.release();}
      await clean();
      expect(await cleanExpiredProviderCalls(worker)).toBe(0);
      expect((await owner.query('SELECT id FROM provider_calls WHERE path=$1',[path])).rowCount).toBe(2);
      for(const role of [api,scheduler]) {
        await expect(role.query('SELECT id FROM provider_calls LIMIT 0')).rejects.toMatchObject(denied);
      }
      await expect(admin.query('DELETE FROM provider_calls WHERE false')).rejects.toMatchObject(denied);
      await expect(worker.query('UPDATE provider_call_rates SET unit_price=1 WHERE false')).rejects.toMatchObject(denied);
    } finally {await owner.query('DELETE FROM provider_calls WHERE path=$1',[path]);}
  });
  it('preserves legacy discovery and lease writes across audio handoff', async () => {
    const tx=await worker.connect();
    const id=randomUUID();
    try {
      await tx.query('BEGIN');
      const discover=()=>tx.query(`INSERT INTO world_ingest_items(platform,platform_item_id,source_key,source_url)
        VALUES ('xiaohongshu',$1,$1,'https://example.org/legacy')
        ON CONFLICT (platform,platform_item_id) DO UPDATE SET last_seen_at=EXCLUDED.last_seen_at
        RETURNING article_id,asr_required,next_action`,[id]);
      const first=(await discover()).rows[0];
      expect(first).toMatchObject({asr_required:false,next_action:'fetch'});
      await tx.query('UPDATE world_ingest_items SET asr_required=true WHERE article_id=$1',[first.article_id]);
      expect((await discover()).rows).toEqual([{...first,asr_required:true}]);
      const legacy=await tx.query(`UPDATE world_ingest_items SET lease_token=gen_random_uuid(),
        lease_until=clock_timestamp()+interval '90 seconds'
        WHERE article_id=$1 AND next_action='fetch' AND lease_until IS NULL RETURNING *`,[first.article_id]);
      expect(legacy.rows[0]).toMatchObject({asr_required:true,attempts:0,next_action:'fetch'});
    } finally {
      await tx.query('ROLLBACK');
      tx.release();
    }
  });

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

  it('keeps ingestion private and grants the API the public event stream and filtered feed view', async () => {
    for (const role of [scheduler, worker]) {
      await role.query('SELECT enabled, daily_minutes, platforms, updated_at FROM collection_config WHERE singleton');
      await role.query('SELECT c.platform, c.tag_id, c.item_count, t.parent_id, t.name, t.enabled FROM collection_topics c JOIN system_tags t ON t.id = c.tag_id');
      await expect(role.query('UPDATE collection_config SET enabled=true WHERE false')).rejects.toMatchObject(denied);
      await expect(role.query('DELETE FROM collection_topics WHERE false')).rejects.toMatchObject(denied);
      await expect(role.query('SELECT updated_by FROM collection_config')).rejects.toMatchObject(denied);
    }
    await api.query('SELECT cursor_id, event_kind, article_id FROM world_changes ORDER BY cursor_id LIMIT 1');
    await api.query('SELECT article_id,tag_id,first_seen_at,input_hash FROM news_feed_candidates LIMIT 0');
    await expect(api.query('SELECT article_id FROM world_ingest_items LIMIT 0')).rejects.toMatchObject(denied);
    await expect(api.query('SELECT article_id FROM news_article_tags LIMIT 0')).rejects.toMatchObject(denied);
    await api.query('SELECT display FROM system_tags LIMIT 0');
    await expect(api.query('UPDATE system_tags SET display=display WHERE false')).rejects.toMatchObject(denied);
    await admin.query('UPDATE system_tags SET display=display WHERE false');
    await admin.query('SELECT tag_id FROM news_tag_follows LIMIT 0');
    await expect(admin.query('SELECT user_id FROM news_tag_follows LIMIT 0')).rejects.toMatchObject(denied);
    for (const role of [worker,scheduler]) {
      await expect(role.query('SELECT tag_id FROM news_tag_follows LIMIT 0')).rejects.toMatchObject(denied);
    }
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

// Simulate the shared ACK login and platform inheritance only inside this run's disposable database.
const ownedRun = /^\/huahuo_test_([0-9a-f]{32})$/.exec(new URL(process.env.TEST_DATABASE_MIGRATION_URL!).pathname)?.[1];
it.skipIf(!ownedRun)('separates the RDS platform administrator from world ingestion runtime rights', async () => {
  const container = 'huahuo-test-postgres-' + ownedRun;
  const label = (name:string) => execFileSync('docker', [
    'inspect', '--format', '{{index .Config.Labels "huahuo.test.' + name + '"}}', container,
  ], { encoding:'utf8' }).trim();
  expect(label('purpose')).toBe('integration');
  expect(label('run')).toBe(ownedRun);
  expect(label('owner')).toBe(await realpath(process.cwd()));
  const sql=(await readFile('scripts/release/changes/20261224-world-pipeline/verify-db.sql','utf8')).trim().replace(/;$/, '')
    .replace("'revoked_at','asr_required'", "'revoked_at','asr_required','asr_material'");
  const asrSql=(await readFile('scripts/release/changes/20261224-world-asr/verify-db.sql','utf8')).trim().replace(/;$/, '');
  const checkAs=(role:string, name:string)=>`SET LOCAL ROLE ${role};
    SELECT '${name}',bool_and(ok) FROM (${sql}) checks; RESET ROLE;`;
  const checkAsr=(role:string, name:string)=>`SET LOCAL ROLE ${role};
    SELECT 'asr ${name}',bool_and(ok) FROM (${asrSql}) checks; RESET ROLE;`;
  const input=`BEGIN;
    CREATE ROLE huahuo_normal NOLOGIN;
    GRANT huahuo_worker,huahuo_scheduler,huahuo_api TO huahuo_normal;
    GRANT huahuo_migrator TO huahuo_admin;
    ${checkAsr('huahuo_normal','shared login')}
    ${checkAsr('huahuo_migrator','migration verifier')}
    ${checkAsr('huahuo_admin','platform admin as runtime')}
    GRANT SELECT (object_version) ON public.world_asr_parts TO huahuo_admin;
    ${checkAsr('huahuo_normal','explicit admin read')}
    REVOKE SELECT (object_version) ON public.world_asr_parts FROM huahuo_admin;
    GRANT SELECT ON public.world_asr_parts TO PUBLIC;
    ${checkAsr('huahuo_normal','public read')}
    REVOKE SELECT ON public.world_asr_parts FROM PUBLIC;
    REVOKE huahuo_worker FROM huahuo_normal;
    ${checkAsr('huahuo_normal','missing worker')}
    GRANT huahuo_worker TO huahuo_normal;
    ${checkAs('huahuo_normal','shared login')}
    ${checkAs('huahuo_migrator','migration verifier')}
    ${checkAs('huahuo_admin','platform admin as runtime')}
    GRANT SELECT ON public.world_ingest_items TO huahuo_admin;
    ${checkAs('huahuo_normal','explicit admin read')}
    ${checkAs('huahuo_migrator','explicit admin read during migration')}
    REVOKE SELECT ON public.world_ingest_items FROM huahuo_admin;
    GRANT UPDATE(pending_plan) ON public.world_ingest_items TO PUBLIC;
    ${checkAs('huahuo_normal','public column grant')}
    REVOKE UPDATE(pending_plan) ON public.world_ingest_items FROM PUBLIC;
    GRANT SELECT(retry_at) ON public.world_provider_backoff TO PUBLIC;
    ${checkAs('huahuo_normal','public cooldown grant')}
    REVOKE SELECT(retry_at) ON public.world_provider_backoff FROM PUBLIC;
    REVOKE UPDATE(asr_required) ON public.world_ingest_items FROM huahuo_worker;
    ${checkAs('huahuo_normal','missing handoff update')}
    GRANT UPDATE(asr_required) ON public.world_ingest_items TO huahuo_worker;
    REVOKE huahuo_scheduler FROM huahuo_normal;
    ${checkAs('huahuo_normal','missing source inserts')}
    GRANT huahuo_scheduler TO huahuo_normal;
    GRANT UPDATE(source_key) ON public.world_ingest_items TO huahuo_normal;
    ${checkAs('huahuo_normal','immutable source change')}
    REVOKE UPDATE(source_key) ON public.world_ingest_items FROM huahuo_normal;
    ${checkAs('huahuo_normal','restored')}
    ROLLBACK;`;
  const result=execFileSync('docker',['exec','-i',container,'psql','-XqAt','-v','ON_ERROR_STOP=1',
    '-U','huahuo_bootstrap','-d','huahuo_test_'+ownedRun],{input,encoding:'utf8',timeout:15000});
  expect(result.trim().split('\n')).toEqual([
    'asr shared login|t','asr migration verifier|t','asr platform admin as runtime|f',
    'asr explicit admin read|f','asr public read|f','asr missing worker|f',
    'shared login|t','migration verifier|t','platform admin as runtime|f','explicit admin read|f',
    'explicit admin read during migration|f','public column grant|f',
    'public cooldown grant|f','missing handoff update|f',
    'missing source inserts|f','immutable source change|f','restored|t',
  ]);
},20000);
