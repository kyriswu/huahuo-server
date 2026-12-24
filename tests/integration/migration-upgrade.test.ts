import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../../src/config/config.js';
import { loadMigrationFiles } from '../../src/db/migration-files.js';
import { migrate, preflightMigrations } from '../../src/db/migrate.js';
import { createDependencies, poolFor } from '../../src/plugins/dependencies.js';

const migrationUrl = process.env.TEST_DATABASE_MIGRATION_URL;
if (!migrationUrl || new URL(migrationUrl).hostname !== '127.0.0.1'
  || !/^\/huahuo_test_[a-z0-9_]+$/.test(new URL(migrationUrl).pathname)) throw new Error('REAL_ISOLATED_TEST_DATABASE_REQUIRED');
const config = loadConfig('migrate', { DATABASE_URL: migrationUrl });
const pool = poolFor(config);
const packaged = loadMigrationFiles();
const current = packaged.at(-1)!.version, next = current + 1;
const name = (version: number) => `${String(version).padStart(4, '0')}_upgrade_probe.sql`;
const probe = () => `migration_probe_${randomUUID().replaceAll('-', '')}`;
async function fixture(sql: string[]) {
  const directory = await mkdtemp(join(tmpdir(), 'huahuo-upgrade-'));
  for (const file of packaged) await writeFile(join(directory, file.name), file.sql);
  for (const [index, content] of sql.entries()) await writeFile(join(directory, name(next + index)), content);
  return directory;
}
async function history() { return (await pool.query('SELECT version,checksum,applied_at FROM schema_migrations ORDER BY version')).rows; }
async function exists(table: string) { return (await pool.query('SELECT to_regclass($1)::text AS name', [`public.${table}`])).rows[0].name !== null; }
async function cleanup(directory: string, tables: string[]) {
  // Only remove versions whose exact checksums belong to this fixture.
  for (const file of loadMigrationFiles(directory).filter(file => file.version > current)) {
    await pool.query('DELETE FROM schema_migrations WHERE version=$1 AND checksum=$2', [file.version, file.checksum]);
  }
  for (const table of tables) await pool.query(`DROP TABLE IF EXISTS ${table}`);
  await rm(directory, { recursive: true, force: true });
}
beforeAll(() => migrate(config), 20000);
afterAll(() => pool.end());

describe('append-only upgrades with real isolated PostgreSQL', () => {
  it('collapses selected leaves per platform to one second-level quota without enabling paused leaves', async () => {
    const client = await pool.connect();
    const [root,topic,a,b,paused,disabled] = Array.from({length:6},()=>randomUUID()) as string[];
    await client.query('BEGIN');
    try {
      await client.query(`INSERT INTO system_tags(id,parent_id,name,code,enabled) VALUES
        ($1,NULL,$1::uuid::text,'root_'||$1::uuid::text,true),
        ($2,$1,'技术','topic_'||$2::uuid::text,true),
        ($3,$2,'机器人','leaf_'||$3::uuid::text,true),
        ($4,$2,'自动化','leaf_'||$4::uuid::text,true),
        ($5,$1,'运动','paused_'||$5::uuid::text,false),
        ($6,$5,'网球','leaf_'||$6::uuid::text,true)`,[root,topic,a,b,paused,disabled]);
      await client.query(`UPDATE collection_config SET platforms=jsonb_set(platforms,'{bilibili,default_count}','20')`);
      await client.query(`INSERT INTO collection_topics(platform,tag_id,item_count) VALUES
        ('bilibili',$1,9), ('bilibili',$2,NULL), ('douyin',$1,10), ('douyin',$2,24),
        ('bilibili',$3,15), ('xiaohongshu',$4,7), ('xiaohongshu',$1,50)`,[a,b,disabled,topic]);
      const sql = packaged.find(file => file.name.endsWith('_collection_second_level.sql'))!.sql;
      const read = async () => (await client.query(`SELECT platform,tag_id,item_count FROM collection_topics
        WHERE tag_id=ANY($1::uuid[]) ORDER BY platform,item_count`,[[topic,a,b,paused,disabled]])).rows;
      await client.query(sql);
      const expected = [
        {platform:'bilibili',tag_id:paused,item_count:15},
        {platform:'bilibili',tag_id:topic,item_count:null},
        {platform:'douyin',tag_id:topic,item_count:24},
        {platform:'xiaohongshu',tag_id:topic,item_count:7},
      ];
      expect(await read()).toEqual(expected);
      await client.query('UPDATE system_tags SET enabled=false WHERE id=$1',[a]);
      await client.query("DELETE FROM collection_topics WHERE platform='douyin' AND tag_id=$1",[topic]);
      await client.query("INSERT INTO collection_topics(platform,tag_id,item_count) VALUES ('douyin',$1,50)",[a]);
      await client.query(sql);
      expect(await read()).toEqual(expected.filter(t=>t.platform!=='douyin'));
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('installs the 0074 ingestion ledger without enabling or changing existing collection plans', async () => {
    const client = await pool.connect();
    const schema = probe();
    await client.query('BEGIN');
    try {
      await client.query(`CREATE SCHEMA ${schema};
        ALTER TABLE public.world_sources SET SCHEMA ${schema};
        ALTER TABLE public.world_ingest_items SET SCHEMA ${schema};
        ALTER TABLE public.world_counters SET SCHEMA ${schema};
        ALTER TABLE public.world_changes SET SCHEMA ${schema}`);
      await client.query(`UPDATE collection_config SET enabled = true, daily_minutes = '{421,1091}',
        platforms = jsonb_set(platforms, '{bilibili,enabled}', 'true')`);
      await client.query("INSERT INTO collection_topics(platform, tag_id, item_count) VALUES ('bilibili', $1, 39)", [randomUUID()]);
      const snapshot = async () => (await client.query(`
        SELECT c.*, (SELECT jsonb_agg(t ORDER BY t.platform, t.tag_id) FROM collection_topics t) AS topics
        FROM collection_config c`)).rows;
      const before = await snapshot();
      await client.query(packaged.find(file => file.version === 74)!.sql);
      expect(await snapshot()).toEqual(before);
      expect((await client.query(`SELECT counter_key FROM world_counters WHERE last_value=0 ORDER BY counter_key`))
        .rows.map(row => row.counter_key)).toEqual(['block', 'build', 'change', 'chunk']);
      expect((await client.query(`SELECT 1 FROM world_sources UNION ALL SELECT 1 FROM world_ingest_items
        UNION ALL SELECT 1 FROM world_changes`)).rows).toEqual([]);
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('moves the WeChat policy and 868 selections to Bilibili while retaining other platforms', async () => {
    const client = await pool.connect();
    const schema = probe();
    const sql = (version: number) => packaged.find(file => file.version === version)!.sql;
    await client.query('BEGIN');
    try {
      await client.query(`CREATE SCHEMA ${schema};
        ALTER TABLE public.collection_config SET SCHEMA ${schema};
        ALTER TABLE public.collection_topics SET SCHEMA ${schema}`);
      for (const version of [70,71,72]) await client.query(sql(version));
      const tag = randomUUID();
      await client.query(`UPDATE collection_config SET enabled=true, daily_minutes='{21,1190}',
        platforms=jsonb_set(platforms,'{xiaohongshu,default_count}','31');
        UPDATE collection_config SET platforms=jsonb_set(platforms,'{douyin,enabled}','true')`);
      await client.query(`INSERT INTO collection_topics(platform,tag_id,item_count)
        VALUES ('xiaohongshu',$1,NULL),('douyin',$1,42)`,[tag]);
      await client.query(`UPDATE collection_config SET platforms=jsonb_set(platforms,'{wechat}',
        '{"enabled":true,"default_count":36}');
        INSERT INTO collection_topics(platform,tag_id,item_count)
        SELECT 'wechat',gen_random_uuid(),CASE WHEN n%2=0 THEN n ELSE NULL END FROM generate_series(1,867) n`);
      await client.query("INSERT INTO collection_topics(platform,tag_id,item_count) VALUES ('wechat',$1,99)",[tag]);
      const before = (await client.query(`SELECT CASE WHEN platform='wechat' THEN 'bilibili' ELSE platform END AS platform,
        tag_id,item_count FROM collection_topics ORDER BY 1,2`)).rows;
      expect(before).toHaveLength(870);
      await client.query('SAVEPOINT missing; DELETE FROM collection_config');
      await expect(client.query(sql(73))).rejects.toThrow('COLLECTION_PLATFORM_MIGRATION_INCOMPLETE');
      await client.query('ROLLBACK TO SAVEPOINT missing');
      await client.query(sql(73));
      expect((await client.query('SELECT platform,tag_id,item_count FROM collection_topics ORDER BY 1,2')).rows).toEqual(before);
      expect((await client.query('SELECT enabled,daily_minutes,platforms FROM collection_config')).rows).toEqual([{
        enabled:true, daily_minutes:[21,1190], platforms:{
          xiaohongshu:{enabled:false,default_count:31}, douyin:{enabled:true,default_count:20},
          bilibili:{enabled:true,default_count:36},
        },
      }]);
      await client.query("INSERT INTO collection_topics(platform,tag_id) VALUES ('bilibili',gen_random_uuid())");
      await expect(client.query("INSERT INTO collection_topics(platform,tag_id) VALUES ('wechat',$1)", [tag]))
        .rejects.toMatchObject({code:'23514'});
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('merges non-default collection policies without rewriting topics and rolls back incomplete input', async () => {
    const client = await pool.connect();
    const schema = probe();
    const sql = (version: number) => packaged.find(file => file.version === version)!.sql;
    await client.query('BEGIN');
    try {
      await client.query(`CREATE SCHEMA ${schema};
        ALTER TABLE public.collection_config SET SCHEMA ${schema};
        ALTER TABLE public.collection_topics SET SCHEMA ${schema}`);
      await client.query(sql(70));
      await client.query(`UPDATE collection_schedule SET enabled=true, daily_minutes='{0,459,1439}';
        UPDATE collection_platforms SET enabled=(platform<>'douyin'),
          default_count=CASE platform WHEN 'xiaohongshu' THEN 1 WHEN 'douyin' THEN 37 ELSE 1000 END`);
      const tagId = randomUUID();
      await client.query(`INSERT INTO collection_topics(platform,tag_id,item_count)
        VALUES ('douyin',$1,53),('wechat',$1,NULL)`, [tagId]);
      const topics = () => client.query('SELECT tableoid,ctid,* FROM collection_topics ORDER BY platform');
      const before = (await topics()).rows;
      await client.query("SAVEPOINT incomplete; DELETE FROM collection_platforms WHERE platform='douyin'");
      await expect(client.query(sql(71))).rejects.toMatchObject({code:'23514'});
      await client.query('ROLLBACK TO SAVEPOINT incomplete');
      expect((await client.query('SELECT count(*)::int AS n FROM collection_platforms')).rows[0].n).toBe(3);
      await client.query(sql(71));
      await client.query("SAVEPOINT not_empty; INSERT INTO collection_platforms(platform) VALUES ('wechat')");
      await expect(client.query(sql(72))).rejects.toThrow('DROP_TABLE_NOT_EMPTY');
      await client.query('ROLLBACK TO SAVEPOINT not_empty');
      await client.query(sql(72));
      expect((await topics()).rows).toEqual(before);
      const config = (await client.query('SELECT * FROM collection_config')).rows;
      expect(config).toEqual([{
        singleton:true, enabled:true, daily_minutes:[0,459,1439], updated_by:null, updated_at:expect.any(Date),
        platforms:{xiaohongshu:{enabled:true,default_count:1},douyin:{enabled:false,default_count:37},
          wechat:{enabled:true,default_count:1000}},
      }]);
      for (const count of [0,1.5,1001,'20',null]) {
        await client.query('SAVEPOINT invalid');
        await expect(client.query(`UPDATE collection_config SET platforms =
          jsonb_set(platforms, '{douyin,default_count}', $1::jsonb)`, [JSON.stringify(count)])).rejects.toMatchObject({code:'23514'});
        await client.query('ROLLBACK TO SAVEPOINT invalid');
      }
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it('moves only active positioning reports, preserving other dimensions and pending submissions', async () => {
    const client = await pool.connect();
    const schema = probe();
    const sql = (version: number) => packaged.find(file => file.version === version)!.sql;
    const [alice, bob, pending] = [randomUUID(), randomUUID(), randomUUID()] as const;
    const profile = { facts: { industry: null }, recommendations: { firstTopic: null } };
    const markdown = '  # 报告\r\n';
    await client.query('BEGIN');
    try {
      await client.query(`CREATE SCHEMA ${schema};
        ALTER TABLE public.user_digital_twins SET SCHEMA ${schema};
        ALTER TABLE public.basic_positioning_analyses SET SCHEMA ${schema}`);
      await client.query(sql(43));
      // Replay the actual pre-cutover definition independently of the latest schema.
      const original = sql(33);
      await client.query(original.slice(original.indexOf('CREATE TABLE public.basic_positioning_analyses'),
        original.indexOf('GRANT SELECT (id, user_id, revoked_at')));
      await client.query('ALTER TABLE basic_positioning_analyses RENAME COLUMN questionnaire_revision TO version');
      await client.query(`ALTER TABLE basic_positioning_analyses ADD COLUMN is_active boolean NOT NULL DEFAULT false,
        ADD CONSTRAINT basic_positioning_active_complete CHECK (NOT is_active OR completed_at IS NOT NULL);
        CREATE UNIQUE INDEX basic_positioning_one_active ON basic_positioning_analyses (user_id) WHERE is_active`);
      await client.query('INSERT INTO users(id) VALUES ($1),($2),($3)', [alice, bob, pending]);
      await client.query(`INSERT INTO user_digital_twins
        (user_id,language_style_version,language_style_markdown,language_style_source_thread_id,language_style_updated_at)
        VALUES ($1,3,'风格','thread',now())`, [alice]);
      await client.query(`INSERT INTO basic_positioning_analyses
        (id,user_id,version,questionnaire_version,business_mode,answers_snapshot,task_id,prompt_version,
         result_schema_version,result,is_active,completed_at)
        SELECT gen_random_uuid(),uid,v,'v2','business','{}',gen_random_uuid(),'2','v1',report,active,
               CASE WHEN report IS NOT NULL THEN now()-interval '1 day' END
        FROM (VALUES ($1::uuid,1,$4::jsonb,true),($1,2,$5,false),($1,3,NULL,false),
                     ($2,1,$5,true),($3,1,NULL,false)) AS x(uid,v,report,active)`,
        [alice,bob,pending,{ ...profile, markdown },profile]);
      await client.query('SAVEPOINT before_copy');
      await client.query("UPDATE basic_positioning_analyses SET result='{}' WHERE is_active");
      await expect(client.query(sql(48))).rejects.toMatchObject({ code: '23514' });
      await client.query('ROLLBACK TO SAVEPOINT before_copy');
      await client.query(sql(48));
      const { rows } = await client.query(`SELECT t.*, t.basic_positioning_updated_at=a.completed_at AS same_time
        FROM user_digital_twins t JOIN basic_positioning_analyses a
          ON a.id=t.basic_positioning_source_analysis_id AND a.user_id=t.user_id`);
      expect(rows).toHaveLength(2);
      expect(rows.find(r => r.user_id === alice)).toMatchObject({ basic_positioning_version: '1',
        basic_positioning_markdown: markdown, basic_positioning_profile: profile, same_time: true,
        language_style_markdown: '风格', language_style_version: 3 });
      expect(rows.find(r => r.user_id === bob)).toMatchObject({ basic_positioning_markdown: null,
        basic_positioning_profile: profile, same_time: true });
      expect((await client.query('SELECT * FROM user_digital_twins')).rowCount).toBe(2);
      const analyses = await client.query('SELECT * FROM basic_positioning_analyses');
      expect(analyses.rowCount).toBe(5);
      expect(analyses.fields.map(f => f.name)).toContain('result');
      // The previous Worker and API must still be able to finish and read a pending submission.
      await client.query(`UPDATE basic_positioning_analyses SET result=$2,completed_at=now(),is_active=true
        WHERE user_id=$1 AND version=1`, [pending,profile]);
      expect((await client.query('SELECT result FROM basic_positioning_analyses WHERE user_id=$1 AND is_active',
        [pending])).rows).toEqual([{ result: profile }]);
      // A final activation by the pre-bridge Worker must survive the second handover.
      await client.query(sql(49));
      await client.query('SAVEPOINT missing_markdown');
      await expect(client.query(sql(50))).rejects.toThrow('POSITIONING_TWIN_COPY_MISMATCH');
      await client.query('ROLLBACK TO SAVEPOINT missing_markdown');
      await client.query("UPDATE basic_positioning_analyses SET result=result || jsonb_build_object('markdown',$1::text) WHERE is_active", [markdown]);
      await client.query('UPDATE user_digital_twins SET basic_positioning_markdown=$1 WHERE user_id=$2', [markdown,bob]);
      await client.query(sql(50));
      const copied = await client.query(`SELECT basic_positioning_profile FROM user_digital_twins WHERE user_id=$1`, [pending]);
      expect(copied.rows).toEqual([{ basic_positioning_profile: profile }]);
      // Rolling back to the bridge release must still allow writing and reading both stores.
      await client.query('SAVEPOINT bridge_writer');
      await client.query('UPDATE basic_positioning_analyses SET is_active=false WHERE user_id=$1', [alice]);
      await client.query(`UPDATE basic_positioning_analyses SET completed_at=now(),result=$2,is_active=true
        WHERE user_id=$1 AND version=3`, [alice,{ ...profile, markdown }]);
      await client.query(`UPDATE user_digital_twins t SET basic_positioning_version=a.version,
        basic_positioning_source_analysis_id=a.id,basic_positioning_updated_at=a.completed_at,
        basic_positioning_profile=a.result-'markdown',basic_positioning_markdown=a.result->>'markdown'
        FROM basic_positioning_analyses a WHERE a.is_active AND a.user_id=t.user_id AND t.user_id=$1`, [alice]);
      expect((await client.query(`SELECT a.version FROM basic_positioning_analyses a JOIN user_digital_twins t
        ON t.basic_positioning_source_analysis_id=a.id AND t.basic_positioning_profile=a.result-'markdown'
        WHERE a.user_id=$1 AND a.is_active`, [alice])).rows).toEqual([{ version: '3' }]);
      await client.query('ROLLBACK TO SAVEPOINT bridge_writer');
      await client.query('UPDATE basic_positioning_analyses SET completed_at=now() WHERE user_id=$1 AND version=3', [alice]);
      expect((await client.query('SELECT result FROM basic_positioning_analyses WHERE user_id=$1 AND version=3',
        [alice])).rows).toEqual([{ result: null }]);
      // A missing current report must abort before any history is removed.
      await client.query('SAVEPOINT cleanup');
      await client.query('DELETE FROM user_digital_twins WHERE user_id=$1', [bob]);
      await expect(client.query(sql(51))).rejects.toThrow('POSITIONING_CURRENT_REPORT_MISSING');
      await client.query('ROLLBACK TO SAVEPOINT cleanup');
      // A newer twin may have superseded the last dual-written report.
      await client.query(`UPDATE user_digital_twins t SET basic_positioning_version=a.version,
        basic_positioning_source_analysis_id=a.id,basic_positioning_updated_at=a.completed_at,
        basic_positioning_markdown='最新报告' FROM basic_positioning_analyses a
        WHERE a.user_id=t.user_id AND t.user_id=$1 AND a.version=3`, [alice]);
      const answers = 'SELECT id,user_id,answers_snapshot,task_id,completed_at FROM basic_positioning_analyses ORDER BY id';
      const twins = 'SELECT * FROM user_digital_twins ORDER BY user_id';
      const before = [(await client.query(answers)).rows, (await client.query(twins)).rows];
      await client.query(sql(51));
      expect([(await client.query(answers)).rows, (await client.query(twins)).rows]).toEqual(before);
      const columns = (await client.query('SELECT * FROM basic_positioning_analyses LIMIT 0')).fields.map(f => f.name);
      expect(columns).not.toContain('result');
      expect(columns).not.toContain('is_active');
      expect((await client.query("SELECT to_regclass('public.basic_positioning_one_active') AS old")).rows).toEqual([{ old: null }]);
      await expect(client.query('UPDATE user_digital_twins SET basic_positioning_markdown=NULL WHERE user_id=$1',
        [alice])).rejects.toMatchObject({ code: '23514' });
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  });

  it.each([false, true])('upgrades existing App configuration data when extra legacy fields are present: %s', async hasExtra => {
    const client = await pool.connect();
    const schema = probe();
    const baseline = packaged.find(file => file.version === 21)!;
    const upgrade = packaged.find(file => file.version === 22)!;
    await client.query('BEGIN');
    try {
      // Restore a v21 table inside this transaction and run the actual migration SQL unchanged.
      await client.query(`CREATE SCHEMA ${schema}`);
      await client.query(`ALTER TABLE public.app_configs SET SCHEMA ${schema}`);
      await client.query(baseline.sql);
      const contact = { email: 'legacy@example.com' };
      const oldContact = hasExtra ? { ...contact, internalNote: 'operator fixture' } : contact;
      const unknown = { internalValue: 'retained for administrator' };
      const updatedAt = new Date('2026-12-01T08:00:00Z');
      await client.query(`INSERT INTO public.app_configs(key,value,revision,updated_at) VALUES
        ('support_contact',$1,4,$3),('old_hidden',$2,3,$3)`, [JSON.stringify(oldContact), JSON.stringify(unknown), updatedAt]);
      await client.query(upgrade.sql);
      const result = await client.query('SELECT key,value,revision,published,updated_at FROM public.app_configs');
      const rows = Object.fromEntries(result.rows.map(({ key, ...row }) => [key, row]));
      expect(rows).toEqual({
        old_hidden: { value: unknown, revision: 3, published: false, updated_at: updatedAt },
        supportContact: { value: contact, revision: 4, published: true, updated_at: updatedAt },
        ...(hasExtra && { support_contact: { value: oldContact, revision: 4, published: false, updated_at: updatedAt } }),
      });
    } finally { await client.query('ROLLBACK'); client.release(); }
  });

  it('requires a valid trace on each new task', async () => {
    const client = await pool.connect(), id = randomUUID();
    const insert = `INSERT INTO public.tasks(id,kind,queue,state,trace_id)
      VALUES($1,'maintenance.check','maintenance','queued',$2) RETURNING trace_id`;
    await client.query('BEGIN');
    try {
      await client.query('SAVEPOINT required_trace');
      await expect(client.query(`INSERT INTO public.tasks(id,kind,queue,state)
        VALUES($1,'maintenance.check','maintenance','queued')`, [id])).rejects.toMatchObject({ code: '23502' });
      await client.query('ROLLBACK TO SAVEPOINT required_trace');
      await expect(client.query(insert, [id, 'bad'])).rejects.toMatchObject({ code: '23514' });
      await client.query('ROLLBACK TO SAVEPOINT required_trace');
      expect((await client.query(insert, [id, 'current-trace'])).rows).toEqual([{ trace_id: 'current-trace' }]);
    } finally { await client.query('ROLLBACK'); client.release(); }
  });
  it('preflights pending SQL with a SELECT-only migration-history role without applying any change', async () => {
    const table = probe(), directory = await fixture([`CREATE TABLE ${table}(id int PRIMARY KEY);`]);
    const before = await history();
    try {
      const result = await preflightMigrations({ ...config, databaseUrl: process.env.TEST_DATABASE_API_URL! }, directory);
      expect(result).toEqual({ applied: packaged.map(file => file.version), pending: [next], current, target: next });
      expect(await history()).toEqual(before); expect(await exists(table)).toBe(false);
    } finally { await cleanup(directory, [table]); }
  });

  it('rejects a file that would commit pending DDL outside the runner transaction', async () => {
    const table = probe(), directory = await fixture([`CREATE TABLE ${table}(id int); COMMIT; SELECT 1/0;`]);
    const before = await history();
    try {
      await expect(migrate(config, directory)).rejects.toThrow('MIGRATION_TRANSACTION_CONTROL');
      expect(await exists(table)).toBe(false); expect(await history()).toEqual(before);
    } finally { await rm(directory, { recursive: true, force: true }); }
  });

  it('refuses the pre-consolidation baseline without changing history or applying pending SQL', async () => {
    // The previous 0001 checksum is evidence distinct from a new ledger at version 1.
    const oldBaseline = '5d77ce9faad63e6e1d04b305562367e4264fa69f3cf041cc2ce4100a436015d5';
    const currentBaseline = packaged[0]!.checksum;
    const table = probe(), directory = await fixture([`CREATE TABLE ${table}(id int);`]);
    try {
      await pool.query('UPDATE schema_migrations SET checksum=$1 WHERE version=1', [oldBaseline]);
      const before = await history();
      await expect(preflightMigrations(config, directory)).rejects.toThrow('MIGRATION_CHECKSUM_MISMATCH');
      await expect(migrate(config, directory)).rejects.toThrow('MIGRATION_CHECKSUM_MISMATCH');
      expect(await history()).toEqual(before);
      expect(await exists(table)).toBe(false);
    } finally {
      await pool.query('UPDATE schema_migrations SET checksum=$1 WHERE version=1', [currentBaseline]);
      await cleanup(directory, [table]);
    }
  });

  it('keeps an older image ready after an additive upgrade while the new image requires its own checksum', async () => {
    const table = probe(), directory = await fixture([`CREATE TABLE ${table}(id int PRIMARY KEY, label text NOT NULL DEFAULT 'default');
      GRANT SELECT,INSERT,UPDATE,DELETE ON ${table} TO huahuo_api;`]);
    const runtime = { ...config, role: 'worker' as const, databaseUrl: process.env.TEST_DATABASE_WORKER_URL!,
      redisCacheUrl: process.env.REDIS_CACHE_URL!, redisQueueUrl: process.env.REDIS_QUEUE_URL! };
    const oldImage = createDependencies(runtime), newImage = createDependencies(runtime, directory);
    const api = poolFor({ ...config, databaseUrl: process.env.TEST_DATABASE_API_URL! });
    const checksum = loadMigrationFiles(directory).at(-1)!.checksum;
    try {
      expect((await oldImage.check()).schema).toBe(true); expect((await newImage.check()).schema).toBe(false);
      expect(await migrate(config, directory)).toEqual({ applied: [next], current: next });
      expect((await oldImage.check()).schema).toBe(true); expect((await newImage.check()).schema).toBe(true);
      await api.query(`INSERT INTO ${table}(id) VALUES(1)`);
      await api.query(`UPDATE ${table} SET label='updated' WHERE id=1`);
      expect((await api.query(`SELECT label FROM ${table} WHERE id=1`)).rows).toEqual([{ label: 'updated' }]);
      await api.query(`DELETE FROM ${table} WHERE id=1`);
      // Readiness is intentionally more permissive than invoking an old migrator.
      await expect(preflightMigrations(config)).rejects.toThrow('MIGRATION_HISTORY_UNKNOWN');
      await pool.query('UPDATE schema_migrations SET checksum=$1 WHERE version=$2', ['0'.repeat(64), next]);
      expect((await oldImage.check()).schema).toBe(true); expect((await newImage.check()).schema).toBe(false);
      await expect(preflightMigrations(config, directory)).rejects.toThrow('MIGRATION_CHECKSUM_MISMATCH');
    } finally {
      await pool.query('UPDATE schema_migrations SET checksum=$1 WHERE version=$2 AND checksum=$3', [checksum, next, '0'.repeat(64)]);
      await Promise.all([oldImage.close(), newImage.close(), api.end()]); await cleanup(directory, [table]);
    }
  });

  it('retains already committed files, rolls back the failing file, and retries only the pending suffix', async () => {
    const first = probe(), second = probe();
    const directory = await fixture([
      `CREATE TABLE ${first}(id int PRIMARY KEY,label text); INSERT INTO ${first} VALUES(1,'preserved');`,
      `CREATE TABLE ${second}(id int PRIMARY KEY); SELECT 1/0;`,
    ]);
    const root = await mkdtemp(join(tmpdir(), 'huahuo-reviewed-upgrade-'));
    try {
      await symlink(directory, join(root, 'migrations'));
      await mkdir(join(root, 'scripts/release'), { recursive: true });
      await writeFile(join(root, 'scripts/release/plan.json'), JSON.stringify({
        version: 1, id: 'compatible-retry', baseRevision: '1'.repeat(40), services: ['api-server', 'worker', 'scheduler', 'admin'],
        database: { migrations: [name(next), name(next + 1)], verifySql: null, dataChange: { mode: 'none', reason: '' } },
        configuration: { mode: 'reuse', changes: [], reviewedFiles: [] }, dependencies: [],
        backfill: { required: false, reference: null }, compatibility: { database: true, api: true, tasks: true, configuration: true },
        rollout: { mode: 'automatic', impact: 'Additive fixture', steps: 'Apply pending versions', recovery: 'Retry reviewed suffix' },
        smoke: 'health',
      }));
      const run = (expectedPending: number[]) => migrate(config, undefined, { root, expectedPending });
      await expect(run([next + 1])).rejects.toThrow('RELEASE_MIGRATIONS_CHANGED');
      expect(await exists(first)).toBe(false);
      await expect(run([next, next + 1])).rejects.toMatchObject({
        message: 'MIGRATION_SQL_FAILED', code: 'MIGRATION_SQL_FAILED', failedVersion: next + 1, applied: [next],
      });
      expect(await exists(first)).toBe(true); expect(await exists(second)).toBe(false);
      expect((await history()).map(row => row.version)).toEqual([...packaged.map(file => file.version), next]);
      await writeFile(join(directory, name(next + 1)), `CREATE TABLE ${second}(id int PRIMARY KEY);`);
      await expect(run([next, next + 1])).rejects.toThrow('RELEASE_MIGRATIONS_CHANGED');
      expect(await run([next + 1])).toEqual({ applied: [next + 1], current: next + 1 });
      expect((await pool.query(`SELECT * FROM ${first}`)).rows).toEqual([{ id: 1, label: 'preserved' }]);
      expect((await run([])).applied).toEqual([]);
    } finally {
      await rm(root, { recursive: true, force: true });
      await cleanup(directory, [first, second]);
    }
  });

  it.each(['gap', 'checksum', 'unknown'] as const)('rejects %s history before any pending DDL', async kind => {
    const first = probe(), second = probe();
    const directory = await fixture([`CREATE TABLE ${first}(id int);`, `CREATE TABLE ${second}(id int);`]);
    const files = loadMigrationFiles(directory);
    const version = kind === 'gap' ? next + 1 : next;
    const checksum = kind === 'checksum' ? '0'.repeat(64) : files.find(file => file.version === version)!.checksum;
    const checkDirectory = kind === 'unknown' ? undefined : directory;
    const error = kind === 'gap' ? 'MIGRATION_HISTORY_GAP' : kind === 'checksum' ? 'MIGRATION_CHECKSUM_MISMATCH' : 'MIGRATION_HISTORY_UNKNOWN';
    await pool.query('INSERT INTO schema_migrations(version,checksum) VALUES($1,$2)', [version, checksum]);
    const before = await history();
    try {
      await expect(preflightMigrations(config, checkDirectory)).rejects.toThrow(error);
      await expect(migrate(config, checkDirectory)).rejects.toThrow(error);
      expect(await history()).toEqual(before); expect(await exists(first)).toBe(false); expect(await exists(second)).toBe(false);
    } finally {
      await pool.query('DELETE FROM schema_migrations WHERE version=$1 AND checksum=$2', [version, checksum]);
      await cleanup(directory, [first, second]);
    }
  });

  it('rolls back pending DDL when its real PostgreSQL statement budget expires', async () => {
    const table = probe(), directory = await fixture([`CREATE TABLE ${table}(id int); SELECT pg_sleep(1);`]);
    const before = await history();
    try {
      await expect(migrate({ ...config, statementTimeout: 100 }, directory)).rejects.toThrow('MIGRATION_SQL_FAILED');
      expect(await exists(table)).toBe(false); expect(await history()).toEqual(before);
    } finally { await cleanup(directory, [table]); }
  });

  it('bounds DDL lock waits while preserving the previous committed file and the old reader', async () => {
    const first = probe(), locked = probe();
    const directory = await fixture([`CREATE TABLE ${first}(id int PRIMARY KEY); INSERT INTO ${first} VALUES(1);`,
      `ALTER TABLE ${locked} ADD COLUMN added text;`]);
    await pool.query(`CREATE TABLE ${locked}(id int PRIMARY KEY); INSERT INTO ${locked} VALUES(1);`);
    const readerPool = poolFor(config), reader = await readerPool.connect();
    try {
      await reader.query('BEGIN'); await reader.query(`SELECT * FROM ${locked}`);
      await expect(migrate({ ...config, migrationLockTimeoutMs: 100, statementTimeout: 1000 }, directory))
        .rejects.toMatchObject({ message: 'MIGRATION_SQL_FAILED', cause: { code: '55P03' } });
      expect((await history()).map(row => row.version)).toEqual([...packaged.map(file => file.version), next]);
      expect((await reader.query(`SELECT * FROM ${locked}`)).rows).toEqual([{ id: 1 }]);
      expect((await pool.query(`SELECT * FROM ${first}`)).rows).toEqual([{ id: 1 }]);
      expect((await pool.query('SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2', ['public', locked])).rows)
        .toEqual([{ column_name: 'id' }]);
    } finally {
      await reader.query('ROLLBACK'); reader.release(); await readerPool.end(); await cleanup(directory, [first, locked]);
    }
  });
});
