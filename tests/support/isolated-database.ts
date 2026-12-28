import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { migrate } from '../../src/db/migrate.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { loadTestConfig } from '../sms-fixture.js';

const roles = ['MIGRATION', 'API', 'ADMIN', 'WORKER', 'SCHEDULER'] as const;
type Role = typeof roles[number];

function docker(...args: string[]) {
  return execFileSync('docker', args, { encoding: 'utf8', timeout: 15_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** A migrated template and a fresh owned database for each test needing global SQL scans. */
export function isolatedDatabaseFixture(label: 'asr' | 'queue' | 'repair' | 'tasks' | 'video' | 'link' | 'metrics') {
  const urls = Object.fromEntries(roles.map(role => [role, new URL(process.env[`TEST_DATABASE_${role}_URL`] ?? '')])) as Record<Role, URL>;
  const base = urls.MIGRATION;
  const run = /^\/huahuo_test_([a-f0-9]{32})$/.exec(base.pathname)?.[1];
  if (!run || process.env.APP_ENV !== 'test' || roles.some(role =>
    urls[role].hostname !== '127.0.0.1' || urls[role].host !== base.host || urls[role].pathname !== base.pathname)) {
    throw new Error('ISOLATED_DATABASE_FIXTURE_REQUIRED');
  }
  const databasePrefix = `huahuo_test_${run}_${label}_`;
  const template = databasePrefix + 'template';
  let container: string;
  const owned = new Set<string>();

  function verifyContainer() {
    const context = docker('context', 'inspect', '--format', '{{.Endpoints.docker.Host}}');
    if (!context.startsWith('unix://') || (process.env.DOCKER_HOST && process.env.DOCKER_HOST !== context)) {
      throw new Error('TEST_LOCAL_DOCKER_REQUIRED');
    }
    const [id, labels, ports, mounts] = docker('inspect', '--format',
      '{{.Id}}\n{{json .Config.Labels}}\n{{json .NetworkSettings.Ports}}\n{{json .Mounts}}',
      `huahuo-test-postgres-${run}`).split('\n');
    const ownership = JSON.parse(labels!);
    const binding = JSON.parse(ports!)['5432/tcp'];
    if (!id || !/^[a-f0-9]{64}$/.test(id) ||
      ownership['huahuo.test.run'] !== run || ownership['huahuo.test.purpose'] !== 'integration' ||
      ownership['huahuo.test.owner'] !== realpathSync(process.cwd()) ||
      binding?.length !== 1 || binding[0].HostIp !== '127.0.0.1' || binding[0].HostPort !== base.port ||
      JSON.parse(mounts!).some((mount: {Type: string}) => mount.Type === 'volume')) {
      throw new Error('TEST_DATABASE_FIXTURE_OWNERSHIP_MISMATCH');
    }
    container = id;
  }

  function create(database: string, from?: string) {
    docker('exec', container, 'createdb', '--username', 'huahuo_bootstrap',
      ...(from ? ['--template', from] : []), database);
    owned.add(database);
    // Database-level CONNECT privileges are not copied by CREATE DATABASE TEMPLATE.
    docker('exec', '--env', `POSTGRES_DB=${database}`, container, 'sh', '/docker-entrypoint-initdb.d/010-roles.sh');
  }

  function url(database: string, role: Role) {
    if (!owned.has(database)) throw new Error('TEST_DATABASE_FIXTURE_NOT_OWNED');
    const result = new URL(urls[role]);
    result.pathname = '/' + database;
    return result.href;
  }

  function drop(database: string) {
    if (!owned.has(database)) return;
    // All names were generated and created by this fixture in the verified disposable container.
    docker('exec', container, 'dropdb', '--username', 'huahuo_bootstrap', '--force', database);
    owned.delete(database);
  }

  return {
    async prepare() {
      verifyContainer();
      create(template);
      const config = loadTestConfig('migrate', { DATABASE_URL: url(template, 'MIGRATION'), APP_ENV: 'test' });
      await migrate(config);
      const pool = poolFor(config);
      try {
        // Match the fixture grants made by scripts/integration.mjs in its main database.
        await pool.query('GRANT SELECT (id,user_id,revoked_at,expires_at,access_expires_at) ON public.user_sessions TO huahuo_worker');
      } finally { await pool.end(); }
    },
    open() {
      if (!owned.has(template)) throw new Error('TEST_DATABASE_TEMPLATE_REQUIRED');
      const database = databasePrefix + randomBytes(5).toString('hex');
      try { create(database, template); }
      catch (error) {
        drop(database);
        throw error;
      }
      return {
        url: (role: Role) => url(database, role),
        close: () => drop(database),
      };
    },
    close() {
      for (const database of [...owned].reverse()) drop(database);
    },
  };
}
