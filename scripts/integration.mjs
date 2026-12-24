import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, realpathSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { integrationGroup, compatibilityTestPassed } from './integration-groups.mjs';
import { cloudMilvusConfig, IsolatedCloudMilvus, TestMilvusError } from './integration-milvus.mjs';

// Separate ephemeral dependencies; never read .env or touch the business stack.
// --milvus-cloud explicitly accepts only Milvus connection parameters from ENV.
// Pins match the project's existing PostgreSQL/Redis images. No implicit pull.
const PG_IMAGE = 'postgres:17.9-bookworm';
const REDIS_IMAGE = 'redis:7.4.8-bookworm';
const MILVUS_IMAGE = 'milvusdb/milvus:v2.6.26';
const args = process.argv.slice(2);
const group = integrationGroup(args);
const withMilvus = args.includes('--milvus');
const world = args.length === 1 && args[0] === '--external-world';
const withManticore = world || args.includes('--manticore');
const withCloudMilvus = process.argv.includes('--milvus-cloud');
const ragDiff = process.argv.includes('--rag-diff');
const ragAcceptance = process.argv.includes('--rag-acceptance');
const voiceprintFixture = process.argv.find(arg => arg.startsWith('--voiceprint-fixtures='));
const root = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), '..'));
const MANTICORE_IMAGE=readFileSync(join(root,'infra/manticore/test-image.lock'),'utf8').trim();
const MANTICORE_CONFIG='/etc/manticoresearch/huahuo-test.conf';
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
function docker(args, code = 'TEST_DOCKER_COMMAND_FAILED', timeout = 30_000) {
  try { return execFileSync('docker', args, { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024, timeout, stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
  catch (error) {
    if (code === 'TEST_MANTICORE_BOOTSTRAP_FAILED') {
      const phase = typeof error.stderr === 'string' && error.stderr.match(/^TEST_MANTICORE_(?:SOCKET_NOT_READY|AUTH_INITIALIZATION_FAILED|AUTH_NOT_READY|SCHEMA_FAILED)$/mu);
      if (phase) throw new IntegrationError(phase[0]);
      if (error.code === 'ETIMEDOUT') throw new IntegrationError('TEST_MANTICORE_BOOTSTRAP_TIMEOUT');
    }
    throw new IntegrationError(code);
  }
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
  if (kind === 'manticore') {
    // The container user must be able to read the same pinned config on both
    // the Linux CI runner and Desktop. Copy it into the entrypoint-owned tree.
    docker(['cp',join(root,'deploy/k8s/manticore/environments/test/manticore.conf'),id+':'+MANTICORE_CONFIG],
      'TEST_MANTICORE_CONFIG_COPY_FAILED');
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

if (withMilvus && args.length === 1) {
  // The standalone voiceprint fixture has its own mode. In the full suite, the
  // long FunASR group can finish and release its database before Milvus starts.
  for (const groupArgs of [['--ci-group=funasr'], ['--ci-group=rest', '--milvus']]) {
    if (interrupted) break;
    const exit = await new Promise(resolve => {
      child = spawn(process.execPath, [fileURLToPath(import.meta.url), ...groupArgs], { cwd: root, stdio: 'inherit' });
      child.once('error', error => {
        console.error(JSON.stringify({ code: 'TEST_PROCESS_START_FAILED', error: error.code }));
        resolve(1);
      });
      child.once('exit', code => resolve(code ?? 1));
    });
    child = undefined;
    if (exit !== 0) process.exitCode ||= 1;
  }
  if (interrupted) process.exitCode = 130;
  process.exit();
}

try {
  if (ragAcceptance && !withMilvus) throw new IntegrationError('TEST_RAG_ACCEPTANCE_REQUIRES_LOCAL_MILVUS');
  if (voiceprintFixture && !withMilvus) throw new IntegrationError('TEST_VOICEPRINT_REQUIRES_LOCAL_MILVUS');
  if (withManticore && withCloudMilvus) throw new IntegrationError('TEST_MANTICORE_REQUIRES_LOCAL_DEPENDENCIES');
  if (withMilvus && withCloudMilvus) throw new IntegrationError('TEST_MILVUS_MODES_CONFLICT');
  if (realpathSync(process.cwd()) !== root) throw new IntegrationError('SERVER_ROOT_REQUIRED');
  const endpoint = docker(['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'], 'LOCAL_DOCKER_REQUIRED');
  if (!endpoint.startsWith('unix://') || (process.env.DOCKER_HOST && !process.env.DOCKER_HOST.startsWith('unix://'))) throw new IntegrationError('LOCAL_DOCKER_REQUIRED');
  docker(['image', 'inspect', PG_IMAGE, REDIS_IMAGE, MANTICORE_IMAGE, ...(withMilvus ? [MILVUS_IMAGE] : [])], 'TEST_LOCAL_IMAGES_REQUIRED');
  tempDirectory = mkdtempSync(join(tmpdir(), 'huahuo-integration-'));
  const credentialsPath = join(tempDirectory, 'postgres.env');
  const variables = { POSTGRES_USER: 'huahuo_bootstrap', POSTGRES_DB: database, POSTGRES_INITDB_ARGS: '--auth-host=scram-sha-256' };
  for (const role of ['BOOTSTRAP', 'MIGRATOR', 'API', 'ADMIN', 'WORKER', 'SCHEDULER']) variables[`POSTGRES_${role === 'BOOTSTRAP' ? '' : `${role}_`}PASSWORD`] = randomBytes(32).toString('hex');
  writeFileSync(credentialsPath, Object.entries(variables).map(([key, value]) => `${key}=${value}`).join('\n'), { mode: 0o600, flag: 'wx' });

  const postgres = create('postgres', ['--tmpfs', '/var/lib/postgresql/data:rw', '--env-file', credentialsPath, '-p', '127.0.0.1::5432', PG_IMAGE]);
  const redis = create('redis', ['--tmpfs', '/data:rw', '-p', '127.0.0.1::6379', REDIS_IMAGE, 'redis-server', '--save', '', '--appendonly', 'no']);
  const milvus = withMilvus ? create('milvus', [
    // Use the disposable container layer for reclaimable disk cache, including on long serial runs.
    '--memory', '1500m', '-e', 'GOMEMLIMIT=380MiB', '-e', 'GOGC=30', '-e', 'GOMAXPROCS=2',
    '-e', 'ETCD_USE_EMBED=true',
    '-e', 'ETCD_DATA_DIR=/var/lib/milvus/etcd', '-e', 'COMMON_STORAGETYPE=local', '-e', 'DEPLOY_MODE=STANDALONE',
    '-p', '127.0.0.1::19530', '-p', '127.0.0.1::9091', MILVUS_IMAGE, 'milvus', 'run', 'standalone']) : undefined;
  const manticore = create('manticore', [
    '--memory', '1g', '--cpus', '0.5', '--tmpfs', '/var/lib/manticore:rw',
    '-p', '127.0.0.1::9308', MANTICORE_IMAGE,
    'searchd', '--config', MANTICORE_CONFIG, '--nodetach',
  ]);
  const pgPort = boundPort(postgres, 5432), redisPort = boundPort(redis, 6379);
  // Allow only process-launch essentials. Inherited DB/model/service credentials,
  // NODE_OPTIONS preloads and dotenv settings cannot reach the test subprocess.
  // Nested fixtures must inspect the same local engine that owns this run.
  const testEnv = { DOCKER_HOST: endpoint };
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
  if (manticore) {
    const sql = ['file-documents-v1.sql','chat-messages-v1.sql','asset-graph-v1.sql','external-world-v1.sql'].map(name => readFileSync(join(root,'infra/manticore',name),'utf8')).join('\n');
    // Bootstrap only the disposable container. The runner captures the two scoped tokens in memory.
    const tokens = docker(['exec', manticore.id, 'bash', '-ec', `
      set -o pipefail
      deadline=$((SECONDS+30))
      until (exec 3<>/dev/tcp/127.0.0.1/9306) 2>/dev/null; do
        if (( SECONDS >= deadline )); then echo TEST_MANTICORE_SOCKET_NOT_READY >&2; exit 1; fi
        sleep 0.2
      done
      export MYSQL_PWD=$(cat /proc/sys/kernel/random/uuid)
      if ! printf 'admin\\n%s\\n%s\\n' "$MYSQL_PWD" "$MYSQL_PWD" |
        gosu manticore searchd --config /etc/manticoresearch/huahuo-test.conf --auth-non-interactive >/dev/null; then
        echo TEST_MANTICORE_AUTH_INITIALIZATION_FAILED >&2; exit 1
      fi
      deadline=$((SECONDS+30))
      until mysql --no-defaults -h127.0.0.1 -P9306 -uadmin --connect-timeout=1 -BN -e 'SELECT 1' >/dev/null 2>&1; do
        if (( SECONDS >= deadline )); then echo TEST_MANTICORE_AUTH_NOT_READY >&2; exit 1; fi
        sleep 0.2
      done
      if ! mysql --no-defaults -h127.0.0.1 -P9306 -uadmin -BN <<SQL
${sql}
CREATE USER 'asset_api' IDENTIFIED BY '$(cat /proc/sys/kernel/random/uuid)';
CREATE USER 'asset_worker' IDENTIFIED BY '$(cat /proc/sys/kernel/random/uuid)';
GRANT read ON 'huahuo_file_document_chunks_v1' TO 'asset_api';
GRANT write ON 'huahuo_file_document_chunks_v1' TO 'asset_api';
GRANT read ON 'huahuo_chat_messages_v1' TO 'asset_api';
GRANT write ON 'huahuo_chat_messages_v1' TO 'asset_api';
GRANT read ON 'huahuo_file_document_chunks_v1' TO 'asset_worker';
GRANT write ON 'huahuo_file_document_chunks_v1' TO 'asset_worker';
GRANT read ON 'huahuo_asset_graph_slots_v1' TO 'asset_worker';
GRANT write ON 'huahuo_asset_graph_slots_v1' TO 'asset_worker';
GRANT read ON 'world_articles_v1' TO 'asset_api';
GRANT read ON 'world_articles_v1' TO 'asset_worker';
GRANT write ON 'world_articles_v1' TO 'asset_worker';
GRANT read ON 'world_source_blocks_v1' TO 'asset_api';
GRANT read ON 'world_source_blocks_v1' TO 'asset_worker';
GRANT write ON 'world_source_blocks_v1' TO 'asset_worker';
GRANT read ON 'world_search_chunks_v1' TO 'asset_api';
GRANT read ON 'world_search_chunks_v1' TO 'asset_worker';
GRANT write ON 'world_search_chunks_v1' TO 'asset_worker';
SQL
      then echo TEST_MANTICORE_SCHEMA_FAILED >&2; exit 1; fi
    `], 'TEST_MANTICORE_BOOTSTRAP_FAILED', 90_000).split('\n').map(line => line.split('\t')[0]);
    if (tokens.length !== 2 || tokens.some(token => !/^[a-f0-9]{64}$/.test(token))) throw new IntegrationError('TEST_MANTICORE_ROLES_FAILED');
    testEnv.TEST_MANTICORE_URL = 'http://127.0.0.1:' + boundPort(manticore, 9308);
    [testEnv.TEST_MANTICORE_READER, testEnv.TEST_MANTICORE_WRITER] = tokens;
  }
  if (ragAcceptance) testEnv.TEST_RAG_ACCEPTANCE = 'true';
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
  console.log(`Ephemeral PostgreSQL/Redis${milvus ? '/Milvus' : ''}${manticore ? '/Manticore' : ''} ready on loopback; no business SQL database, volume, model or OSS configuration used.`);
  // Rehearse the actual declared deployed SQL baseline before the fresh business
  // suite initializes any tables. Both phases use only this runner's resources.
  const rehearsalExit = await new Promise((resolve, reject) => {
    // Rehearse each isolated database, but publish the shared schema diff once.
    const env = { ...testEnv };
    if (process.env.GITHUB_STEP_SUMMARY && (!group || ['rest', 'remaining'].includes(group.name))) {
      env.GITHUB_STEP_SUMMARY = process.env.GITHUB_STEP_SUMMARY;
    }
    child = spawn('node', ['--import', 'tsx', 'src/entrypoints/release-rehearsal.ts'], { cwd: root, env, stdio: 'inherit' });
    child.once('error', () => reject(new IntegrationError('TEST_PROCESS_START_FAILED')));
    child.once('exit', code => resolve(code));
  });
  checkInterrupted();
  if (rehearsalExit !== 0) throw new IntegrationError('TEST_RELEASE_REHEARSAL_FAILED');

  // Only the disposable Admin login needs a fixture for the shared runtime’s existing recorder access.
  const fixtureOwner = new pg.Client({ connectionString: testEnv.TEST_DATABASE_MIGRATION_URL });
  try {
    await fixtureOwner.connect();
    await fixtureOwner.query(`GRANT SELECT (user_id, device_id, unbound_at, bound_at, binding_id)
      ON public.recorder_bindings TO huahuo_admin`);
  } finally { await fixtureOwner.end(); }

  const plan = JSON.parse(readFileSync(join(root, 'scripts/release/plan.json'), 'utf8'));
  const evidenceFile = !photoFixture && !ragDiff && !ragAcceptance && plan.database.compatibilityEvidence?.test;
  const evidenceReport = evidenceFile && (!group || group.ownsEvidence(evidenceFile))
    ? join(tempDirectory, 'compatibility-test.json') : undefined;
  if (group) console.log(`Integration group: ${group.name}${evidenceReport ? ' (verifying ' + evidenceFile + ')' : ''}`);
  const exit = await new Promise((resolve, reject) => {
    const suite = world
      ? ['exec','vitest','run','tests/integration/world-', 'tests/integration/system-tags.test.ts', 'tests/integration/migration-upgrade.test.ts',
        'tests/integration/no-foreign-keys.test.ts', ...(evidenceFile ? [evidenceFile] : []), '--exclude','**/.local/**']
      : withManticore
      ? ['exec', 'vitest', 'run', 'tests/integration/chat.test.ts', 'tests/integration/knowledge-base.test.ts', 'tests/integration/document-extraction.test.ts', 'tests/integration/release-gates.test.ts',
        '-t', '^chat\\b|Manticore|publishes incremental graph links|indexes imported documents for RAG|applies the default document parsing and outline policy|publishes shared file metadata only']
      : args.length === 1 && args[0] === '--jev'
      ? ['exec', 'vitest', 'run', 'tests/integration/jev.test.ts', ...(evidenceFile ? [evidenceFile] : []), '--exclude', '**/.local/**']
      : args.length === 1 && args[0] === '--speech'
      ? ['exec', 'vitest', 'run', 'tests/integration/speech.test.ts', ...(evidenceFile ? [evidenceFile] : []), '--exclude', '**/.local/**']
      : ragAcceptance ? ['exec','vitest','run','tests/integration/rag-acceptance.test.ts'] : group ? group.suite : ragDiff
      ? ['exec', 'vitest', 'run', 'tests/integration/knowledge-base.test.ts', '-t', 'RAG diff']
      : voiceprintFixture || process.argv.includes('--voiceprint')
      ? ['exec', 'vitest', 'run', 'tests/integration/voiceprint-app.test.ts', 'tests/integration/funasr-workflow.test.ts', 'tests/integration/link-media-asr.test.ts',
        '--exclude', '**/.local/**', '-t', 'voiceprint']
      : photoFixture
      ? ['exec', 'vitest', 'run', 'tests/integration/document-extraction.test.ts', '-t', 'reads an uploaded image through the real local Docling service']
      : ['test:integration:inner'];
    child = spawn('pnpm', [...suite, '--maxWorkers=1', '--no-file-parallelism',
      ...(withCloudMilvus ? ['--testTimeout=30000'] : []),
      ...(withCloudMilvus || evidenceReport ? ['--reporter', withCloudMilvus ? 'verbose' : 'default'] : []),
      ...(evidenceReport ? ['--reporter', 'json', `--outputFile.json=${evidenceReport}`] : [])],
      { cwd: root, env: testEnv, stdio: 'inherit' });
    child.once('error', () => reject(new IntegrationError('TEST_PROCESS_START_FAILED')));
    child.once('exit', code => resolve(code));
  });
  checkInterrupted();
  if (exit !== 0) throw new IntegrationError('INTEGRATION_TESTS_FAILED');
  if (evidenceReport) {
    try {
      const report = JSON.parse(readFileSync(evidenceReport, 'utf8'));
      if (!compatibilityTestPassed(report, join(root, evidenceFile), plan.database.compatibilityEvidence.caseName)) throw new Error();
    } catch { throw new IntegrationError('TEST_SCHEMA_COMPATIBILITY_EVIDENCE_NOT_EXECUTED'); }
  }
  console.log(`Real isolated PostgreSQL/Redis${milvus || withCloudMilvus ? '/Milvus' : ''}${manticore ? '/Manticore' : ''} integration ${group ? 'group ' + group.name : 'suite'} passed.`);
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
      const { State: state } = inspectOwned(resource);
      if (state.Status === 'exited' || state.Dead) {
        console.error(JSON.stringify({ code: 'TEST_DEPENDENCY_EXITED', dependency: resource.kind,
          exitCode: state.ExitCode, oomKilled: state.OOMKilled }));
        if (resource.kind==='manticore') {
          // Startup logs contain only this disposable instance. Limit diagnostics
          // to failure lines and omit any authentication-related line.
          try {
            const logs=docker(['logs','--tail','40',resource.id]);
            for(const line of logs.split('\n').filter(line=>/fatal|error|denied|failed|permission/iu.test(line)
              && !/token|password|authorization|secret|credential/iu.test(line)))
              console.error(JSON.stringify({code:'TEST_MANTICORE_STARTUP',detail:line.slice(0,300)}));
          } catch {
            // Continue removing the disposable container if its logs are unavailable.
          }
        }
        process.exitCode ||= 1;
      }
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
