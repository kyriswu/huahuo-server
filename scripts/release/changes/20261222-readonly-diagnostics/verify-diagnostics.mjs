// Run only inside the authorized test Admin container after deployment.
// No user IDs, uploaded logs, user data or mutating endpoints are used.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { loadConfig } from '../../../../dist/config/config.js';
import { diagnosticSettings } from '../../../../dist/modules/diagnostics/config.js';
import { assertReadOnlyConnection, diagnosticPool, PostgresBusinessReader } from '../../../../dist/modules/diagnostics/database.js';
import { HarnessComposer } from '../../../../dist/modules/diagnostics/remote.js';
import { LokiReader } from '../../../../dist/modules/diagnostics/loki.js';

let pool;
try {
  const config = loadConfig('admin');
  assert.equal(config.appEnv, 'test');
  const settings = diagnosticSettings(config);
  assert.ok(settings);
  pool = diagnosticPool(settings, config);
  const client = await pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    await assertReadOnlyConnection(client, decodeURIComponent(new URL(settings.databaseUrl).pathname.slice(1)));
    await client.query('SELECT log_id FROM public.client_logs LIMIT 0');
    await client.query('SELECT state FROM public.asr_transcription_logs LIMIT 0');
    await client.query('SELECT task_id FROM public.file_documents LIMIT 0');
    await client.query('COMMIT');
  } finally { client.release(true); }
  console.log('DIAGNOSTICS_READONLY_DB_OK');
  const signal = AbortSignal.timeout(15_000);
  const composer = new HarnessComposer(settings);
  const answer = await composer.chat({question:'日志里何时断开', history:[], facts:[]}, signal);
  assert.equal(answer, '现有记录里查不到。');
  const reader = new PostgresBusinessReader(pool, settings.databaseUrl);
  const missingUser = randomUUID(), now = Date.now();
  assert.deepEqual(await reader.registeredCopies({userId:missingUser,logDate:new Date(now).toISOString().slice(0,10)}, 1, signal), []);
  assert.deepEqual(await reader.tasksByTrace(missingUser, now-30_000, now, [randomUUID()], signal), []);
  console.log('DIAGNOSTICS_HARNESS_OK');
  const nonexistent = randomUUID();
  const log = await new LokiReader(settings).related({ id: nonexistent, resourceId: null, assetId: null, taskId: nonexistent,
    at: new Date(Date.now()-30_000), updatedAt: new Date(), state: null, errorCode: null, traceId: null,
    resource: 'unknown', bytes: null, acceptedAt: null, finishedAt: null, logState: null, linked: false }, signal);
  assert.equal(log.state, 'no-match');
  console.log('DIAGNOSTICS_LOKI_QUERY_OK');
} catch {
  console.error('DIAGNOSTICS_VERIFICATION_FAILED');
  process.exitCode = 1;
} finally { await pool?.end(); }
