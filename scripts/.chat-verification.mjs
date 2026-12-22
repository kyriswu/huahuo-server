import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { cloudMilvusConfig, IsolatedCloudMilvus, TestMilvusError } from './integration-milvus.mjs';

// Separate ephemeral dependencies; never read .env or touch the business stack.
// --milvus-cloud explicitly accepts only Milvus connection parameters from ENV.
// Pins match the project's existing PostgreSQL/Redis images. No implicit pull.
const PG_IMAGE = 'postgres:17.9-bookworm';
const REDIS_IMAGE = 'redis:7.4.8-bookworm';
const MILVUS_IMAGE = 'milvusdb/milvus:v2.6.26';
const withMilvus = process.argv.includes('--milvus');
const withCloudMilvus = process.argv.includes('--milvus-cloud');
const ragDiff = process.argv.includes('--rag-diff');
const searchBenchmark = process.argv.includes('--search-benchmark');
const voiceprintFixture = process.argv.find(arg => arg.startsWith('--voiceprint-fixtures='));
const root = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
const runId = randomBytes(16).toString('hex');
const database = `huahuo_test_${runId}`;
const drainDatabase = `${database}_drain`;
const resources = [];
let tempDirectory;
let child;
let interrupted = false;
let cloudMilvus;

class IntegrationError extends Error {
  constructor(code) { super(code); this.name = 'IntegrationError'; }
}
function docker(args, code = 'TEST_DOCKER_COMMAND_FAILED') {
  try { return execFileSync('docker', args, { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout: 30_000, stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
  catch { throw new IntegrationError(code); }
}
function checkInterrupted() { if (interrupted) throw new IntegrationError('TEST_INTERRUPTED'); }
function inspectOwned(resource) {
  const value = JSON.parse(docker(['inspect', resource.id], 'TEST_RESOURCE_INSPECT_FAILED'))[0];
  if (value?.Id !== resource.id || value?.Config?.Labels?.['huahuo.test.run'] !== runId || value?.Config?.Labels?.['huahuo.test.owner'] !== root || value?.Config?.Labels?.['huahuo.test.purpose'] !== 'integration') throw new IntegrationError('TEST_RESOURCE_OWNERSHIP_MISMATCH');
  if (value.Mounts.some(mount => mount.Type === 'volume')) throw new IntegrationError('TEST_PERSISTENT_VOLUME_FORBIDDEN');
  return value;
}
function create(kind, args) {
  checkInterrupted();
  const id = docker(['create', '--pull=never', '--name', `huahuo-test-${kind}-${runId}`, '--label', `huahuo.test.run=${runId}`, '--label', `huahuo.test.owner=${root}`, '--label', 'huahuo.test.purpose=integration', ...args], 'TEST_CONTAINER_CREATE_FAILED');
  if (!/^[a-f0-9]{64}$/u.test(id)) throw new IntegrationError('TEST_CONTAINER_ID_INVALID');
  const resource = { id, kind };
  // Capture the immutable ID before start so failed starts are also cleaned up.
  resources.push(resource);
  inspectOwned(resource);
  // Docker Desktop can expose host scripts as executable on a noexec bind mount.
  // Copy the same bootstrap into this disposable container before its first start.
  if (kind === 'postgres') {
    docker(['cp', join(root, 'infra/postgres/init') + '/.', id + ':/docker-entrypoint-initdb.d/'], 'TEST_BOOTSTRAP_COPY_FAILED');
  }
  docker(['start', id], 'TEST_CONTAINER_START_FAILED');
  return resource;
}
function boundPort(resource, containerPort) {
  const bindings = inspectOwned(resource).NetworkSettings.Ports?.[`${containerPort}/tcp`];
  const port = Number(bindings?.[0]?.HostPort);
  if (bindings?.length !== 1 || bindings[0].HostIp !== '127.0.0.1' || !Number.isInteger(port) || port < 1 || port > 65535) throw new IntegrationError('TEST_LOOPBACK_PORT_REQUIRED');
  return port;
}
function signalHandler() { interrupted = true; child?.kill('SIGTERM'); }
process.once('SIGINT', signalHandler);
process.once('SIGTERM', signalHandler);

try {
  if (searchBenchmark && !withMilvus) throw new IntegrationError('TEST_SEARCH_BENCHMARK_REQUIRES_LOCAL_MILVUS');
  if (voiceprintFixture && !withMilvus) throw new IntegrationError('TEST_VOICEPRINT_REQUIRES_LOCAL_MILVUS');
  if (withMilvus && withCloudMilvus) throw new IntegrationError('TEST_MILVUS_MODES_CONFLICT');
  if (realpathSync(process.cwd()) !== root) throw new IntegrationError('SERVER_ROOT_REQUIRED');
  const endpoint = docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], 'LOCAL_DOCKER_REQUIRED');
  if (!endpoint.startsWith('unix://') || (process.env.DOCKER_HOST && !process.env.DOCKER_HOST.startsWith('unix://'))) throw new IntegrationError('LOCAL_DOCKER_REQUIRED');
  docker(['image', 'inspect', PG_IMAGE, REDIS_IMAGE, ...(withMilvus ? [MILVUS_IMAGE] : [])], 'TEST_LOCAL_IMAGES_REQUIRED');
  tempDirectory = mkdtempSync(join(tmpdir(), 'huahuo-integration-'));
  const credentialsPath = join(tempDirectory, 'postgres.env');
  const variables = { POSTGRES_USER: 'huahuo_bootstrap', POSTGRES_DB: database, POSTGRES_INITDB_ARGS: '--auth-host=scram-sha-256' };
  for (const role of ['BOOTSTRAP', 'MIGRATOR', 'API', 'ADMIN', 'WORKER', 'SCHEDULER']) variables[`POSTGRES_${role === 'BOOTSTRAP' ? '' : `${role}_`}PASSWORD`] = randomBytes(32).toString('hex');
  writeFileSync(credentialsPath, Object.entries(variables).map(([key, value]) => `${key}=${value}`).join('\n'), { mode: 0o600, flag: 'wx' });

  const postgres = create('postgres', ['--tmpfs', '/var/lib/postgresql/data:rw', '--env-file', credentialsPath, '-p', '127.0.0.1::5432', PG_IMAGE]);
  const redis = create('redis', ['--tmpfs', '/data:rw', '-p', '127.0.0.1::6379', REDIS_IMAGE, 'redis-server', '--save', '', '--appendonly', 'no']);
  const milvus = withMilvus ? create('milvus', ['--tmpfs', '/var/lib/milvus:rw', '-e', 'ETCD_USE_EMBED=true',
    '-e', 'ETCD_DATA_DIR=/var/lib/milvus/etcd', '-e', 'COMMON_STORAGETYPE=local', '-e', 'DEPLOY_MODE=STANDALONE',
    '-p', '127.0.0.1::19530', '-p', '127.0.0.1::9091', MILVUS_IMAGE, 'milvus', 'run', 'standalone']) : undefined;
  const pgPort = boundPort(postgres, 5432), redisPort = boundPort(redis, 6379);
  // Allow only process-launch essentials. Inherited DB/model/service credentials,
  // NODE_OPTIONS preloads and dotenv settings cannot reach the test subprocess.
  const testEnv = {};
  for (const key of ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'TZ', 'TERM', 'CI', 'VOLTA_HOME', 'VOLTA_FEATURE_PNPM']) if (process.env[key] !== undefined) testEnv[key] = process.env[key];
  // Opt in explicitly to the local native fixture (input.mp4, expected output.wav and convert).
  const nativeFixture = process.argv.find(arg => arg.startsWith('--video-native-fixture='));
  if (nativeFixture) testEnv.TEST_VIDEO_NATIVE_FIXTURE = realpathSync(nativeFixture.slice('--video-native-fixture='.length));
  const photoFixture = process.argv.find(arg => arg.startsWith('--photo-ocr-fixture='));
  if (photoFixture) testEnv.TEST_PHOTO_OCR_FIXTURE = realpathSync(photoFixture.slice('--photo-ocr-fixture='.length));
  if (voiceprintFixture) {
    const localProvider = /^http:\/\/127\.0\.0\.1:\d{1,5}$/u;
    if (!localProvider.test(process.env.TEST_VOICEPRINT_BASE_URL ?? '') || !process.env.VOICEPRINT_API_TOKEN) {
      throw new IntegrationError('TEST_VOICEPRINT_LOCAL_PROVIDER_REQUIRED');
    }
    testEnv.TEST_VOICEPRINT_FIXTURES = realpathSync(voiceprintFixture.slice('--voiceprint-fixtures='.length));
    testEnv.TEST_VOICEPRINT_BASE_URL = process.env.TEST_VOICEPRINT_BASE_URL;
    testEnv.VOICEPRINT_API_TOKEN = process.env.VOICEPRINT_API_TOKEN;
  }
  Object.assign(testEnv, { APP_ENV: 'test', PROCESSING_NODES_CLOUD_CONTROL_ENABLED: 'false', DATABASE_SSL_MODE: 'disable', RAG_PROVIDER_MODE: 'disabled', RAG_RERANK_PROVIDER: 'disabled', ALIYUN_RAM_ACCESS_KEY_ID: 'fixture-access-id', ALIYUN_RAM_ACCESS_KEY_SECRET: 'fixture-access-secret', SMS_ALIYUN_SIGN_NAME: '花火测试', SMS_ALIYUN_TEMPLATE_CODE: 'SMS_123456', ALLOW_MOCK_PROVIDERS: 'false', LOG_LEVEL: 'silent', REDIS_CACHE_URL: `redis://127.0.0.1:${redisPort}/14`, REDIS_QUEUE_URL: `redis://127.0.0.1:${redisPort}/15` });
  for (const role of ['MIGRATOR', 'API', 'ADMIN', 'WORKER', 'SCHEDULER']) {
    const roleKey = role === 'MIGRATOR' ? 'MIGRATION' : role;
    const url = new URL(`postgresql://huahuo_${role.toLowerCase()}:${variables[`POSTGRES_${role}_PASSWORD`]}@127.0.0.1:${pgPort}/${database}`);
    testEnv[`TEST_DATABASE_${roleKey}_URL`] = url.href;
    url.pathname = drainDatabase;
    testEnv[`TEST_DRAIN_DATABASE_${roleKey}_URL`] = url.href;
  }
  if (milvus) Object.assign(testEnv, {
    TEST_MILVUS_MODE: 'local', TEST_MILVUS_ADDRESS: `127.0.0.1:${boundPort(milvus, 19530)}`,
    TEST_MILVUS_USERNAME: 'root', TEST_MILVUS_PASSWORD: 'Milvus', TEST_MILVUS_TLS: 'false', TEST_MILVUS_DATABASE: 'default',
  });
  if (searchBenchmark) testEnv.TEST_SEARCH_BENCHMARK = 'true';
  if (ragDiff) testEnv.TEST_RAG_DIFF = 'true';
  const milvusHealthUrl = milvus ? `http://127.0.0.1:${boundPort(milvus, 9091)}/healthz` : undefined;

  const deadline = Date.now() + 60_000;
  let ready = false;
  while (Date.now() < deadline) {
    checkInterrupted();
    const client = new pg.Client({ connectionString: testEnv.TEST_DATABASE_MIGRATION_URL, connectionTimeoutMillis: 500, query_timeout: 1000 });
    try {
      await client.connect(); await client.query('SELECT 1');
      const milvusReady = !milvusHealthUrl || (await fetch(milvusHealthUrl, { signal: AbortSignal.timeout(1500) })).ok;
      if (milvusReady && docker(['exec', redis.id, 'redis-cli', 'PING'], 'TEST_REDIS_NOT_READY') === 'PONG') { ready = true; break; }
      await new Promise(resolve => setTimeout(resolve, 500));
    } catch { await new Promise(resolve => setTimeout(resolve, 500)); }
    finally { await client.end().catch(() => undefined); }
  }
  if (!ready) throw new IntegrationError('TEST_DEPENDENCIES_NOT_READY');
  checkInterrupted();
  // The handover scheduler scans the entire SQL outbox, independently of the Redis prefix.
  docker(['exec', postgres.id, 'createdb', '--username', variables.POSTGRES_USER, drainDatabase], 'TEST_DRAIN_DATABASE_CREATE_FAILED');
  docker(['exec', '--env', `POSTGRES_DB=${drainDatabase}`, postgres.id, 'sh', '/docker-entrypoint-initdb.d/010-roles.sh'], 'TEST_DRAIN_DATABASE_BOOTSTRAP_FAILED');
  if (withCloudMilvus) {
    const connection = cloudMilvusConfig(process.env);
    // Proxy usage must be explicit; a Docker-only host.docker.internal proxy
    // cannot be assumed to work when this runner executes on the host.
    if (connection.proxy) process.env.grpc_proxy = connection.proxy;
    cloudMilvus = new IsolatedCloudMilvus(connection, runId);
    console.log(`Provisioning isolated cloud Milvus database: ${cloudMilvus.database}`);
    Object.assign(testEnv, await cloudMilvus.create());
    checkInterrupted();
    console.log('Cloud Milvus isolated database ready; business databases/collections are not used.');
  }
  console.log(`Ephemeral PostgreSQL/Redis${milvus ? '/Milvus' : ''} ready on loopback; no business SQL database, volume, model or OSS configuration used.`);
  const upgrade = `
    import {mkdtemp,copyFile,rm} from 'node:fs/promises';
    import {tmpdir} from 'node:os';
    import {join} from 'node:path';
    import assert from 'node:assert/strict';
    import {migrate} from './src/db/migrate.ts';
    import {loadMigrationFiles} from './src/db/migration-files.ts';
    import {poolFor} from './src/plugins/dependencies.ts';
    import {loadTestConfig} from './tests/sms-fixture.ts';
    const config=loadTestConfig('migrate',{DATABASE_URL:process.env.TEST_DATABASE_MIGRATION_URL});
    const dir=await mkdtemp(join(tmpdir(),'chat-test-baseline-'));
    const db=poolFor(config);
    try {
      const files = loadMigrationFiles();
      const baseline = files.findIndex(file => file.name.endsWith('_chat_attachment_questions.sql'));
      assert.ok(baseline > 0 && files[baseline + 1]?.name.endsWith('_chat_execution_steps.sql'));
      for (const {name} of files.slice(0, baseline))
        await copyFile(join('migrations',name),join(dir,name));
      assert.equal((await migrate(config,dir)).current,baseline);
      assert.deepEqual((await migrate(config,'migrations')).applied,files.slice(baseline).map(file => file.version));
      assert.deepEqual((await migrate(config,'migrations')).applied,[]);
      assert.equal((await db.query("SELECT count(*) FROM pg_constraint WHERE connamespace='public'::regnamespace AND contype='f'")).rows[0].count,'0');
      assert.equal((await db.query("SELECT count(*) FROM pg_indexes WHERE schemaname='public' AND tablename IN ('chat_turns','chat_reply_chunks','chat_conversations','chat_conversation_deletions')")).rows[0].count,'11');
      console.log('Chat migrations verified; idempotent rerun, chat indexes and zero physical foreign keys.');
    }finally {await db.end();await rm(dir,{recursive:true,force:true});}
  `;
  const result = await new Promise((resolve,reject)=>{
    child=spawn('node',['--import','tsx','--input-type=module','-e',upgrade],{cwd:root,env:testEnv,stdio:'inherit'});
    child.once('error',reject);child.once('exit',resolve);
  });
  if(result!==0) throw new IntegrationError('CHAT_SCHEMA_UPGRADE_FAILED');
  const mastraFixture = process.argv.find(arg => arg.startsWith('--mastra-fixture='));
  if (mastraFixture) {
    const directory=realpathSync(mastraFixture.slice('--mastra-fixture='.length));
    const status=await new Promise((resolve,reject)=>{
      child=spawn('node',['--import','tsx','tests/support/mastra-chat-history.mjs',directory],{cwd:root,env:testEnv,stdio:'inherit'});
      child.once('error',reject);child.once('exit',resolve);
    });
    if (status!==0) throw new IntegrationError('MASTRA_THREAD_FIXTURE_FAILED');
  }
  const exit = await new Promise((resolve,reject) => {
    child = spawn('pnpm',['exec','vitest','run','tests/integration/chat.test.ts','tests/integration/content-assets.test.ts',
      'tests/integration/document-extraction.test.ts','tests/integration/task-delivery-repair.test.ts',
      '-t','chat|P06 personal contentAssets|callback|cancel|delivery repair','--exclude','**/.local/**',
      '--maxWorkers=1','--no-file-parallelism'],{cwd:root,env:testEnv,stdio:'inherit'});
    child.once('error',reject);
    child.once('exit',resolve);
  });
  if (exit !== 0) throw new IntegrationError('CHAT_TESTS_FAILED');
  console.log(`Real isolated PostgreSQL/Redis${milvus || withCloudMilvus ? '/Milvus' : ''} integration suite passed.`);
} catch (error) {
  console.error(JSON.stringify({ code: error instanceof IntegrationError || error instanceof TestMilvusError ? error.message : 'INTEGRATION_RUNNER_FAILED' }));
  process.exitCode = interrupted ? 130 : 1;
} finally {
  let cleanupFailed = false;
  if (cloudMilvus) {
    try {
      await cloudMilvus.cleanup();
      console.log('Cloud Milvus cleanup completed; only this run\'s temporary database/collections were eligible.');
    } catch (error) {
      cleanupFailed = true;
      console.error(JSON.stringify({ code: error instanceof TestMilvusError ? error.message : 'TEST_CLOUD_MILVUS_CLEANUP_FAILED', database: cloudMilvus.database }));
    }
  }
  for (const resource of resources.reverse()) {
    try {
      inspectOwned(resource);
      docker(['rm', '--force', resource.id], 'TEST_CONTAINER_CLEANUP_FAILED');
    } catch { cleanupFailed = true; }
  }
  if (tempDirectory) {
    try {
      rmSync(join(tempDirectory, 'compatibility-test.json'), { force: true });
      unlinkSync(join(tempDirectory, 'postgres.env'));
      rmdirSync(tempDirectory);
    }
    catch { cleanupFailed = true; }
  }
  process.removeListener('SIGINT', signalHandler);
  process.removeListener('SIGTERM', signalHandler);
  if (cleanupFailed) { console.error(JSON.stringify({ code: 'TEST_CLEANUP_INCOMPLETE' })); process.exitCode ||= 1; }
  else if (resources.length) console.log('Removed only this run\'s owned temporary containers and credentials; no volumes were deleted.');
}
