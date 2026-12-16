import { readFile } from 'node:fs/promises';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { migrate } from '../../src/db/migrate.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { loadTestConfig } from '../sms-fixture.js';

const migrationUrl = process.env.TEST_DATABASE_MIGRATION_URL;
if (!migrationUrl || !/^\/huahuo_test_[a-z0-9_]+$/.test(new URL(migrationUrl).pathname)) {
  throw new Error('ISOLATED_TEST_DATABASE_REQUIRED');
}
const migrator = loadTestConfig('migrate', { ...process.env, DATABASE_URL: migrationUrl });
const root = poolFor(migrator);

beforeAll(async () => {
  await migrate(migrator);
}, 20_000);

afterAll(() => root.end());

it('removes the old table while keeping the App configuration tables', async () => {
  const result = await root.query(`SELECT to_regclass('public.home_banners') IS NULL AS retired,
      to_regclass('public.app_configs') IS NOT NULL AND to_regclass('public.app_config_templates') IS NOT NULL
      AND to_regclass('public.app_config_items') IS NOT NULL AS configured`);
  expect(result.rows).toEqual([{ retired: true, configured: true }]);
});

it('blocks retirement even when the only banner is soft-deleted', async () => {
  const client = await root.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    await client.query(await readFile('migrations/0012_home_banners.sql', 'utf8'));
    await client.query(await readFile('migrations/0044_home_banner_deletion.sql', 'utf8'));
    await client.query(`INSERT INTO public.home_banners (id, img_url, title, type, url, sort_order, deleted_at)
      VALUES (gen_random_uuid(), 'https://example.org/a.png', '旧轮播图', 'h5', 'https://example.org', 0, now())`);
    const retire = await readFile('migrations/0059_retire_home_banners.sql', 'utf8');
    await expect(client.query(retire)).rejects.toMatchObject({ message: 'DROP_TABLE_NOT_EMPTY' });
  } finally {
    await client.query('ROLLBACK');
    client.release();
  }
});
