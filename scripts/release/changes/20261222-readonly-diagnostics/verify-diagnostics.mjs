// Run only inside the authorized test Admin container after deployment.
// No user IDs, uploaded logs, user data or mutating endpoints are used.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { loadConfig } from '../../../../dist/config/config.js';
import { diagnosticSettings } from '../../../../dist/modules/diagnostics/config.js';
import { assertReadOnlyConnection, diagnosticPool } from '../../../../dist/modules/diagnostics/database.js';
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
  const planned = await composer.plan({ question: '文档解析', previous: 'unknown', clues: ['document'] }, signal);
  assert.equal(planned.scenario, 'document');
  const report = await composer.report({ ...planned, finding: 'no-match', resource: 'unknown', clientIssue: 'none',
    loki: 'unscoped', truncated: false }, signal);
  assert.equal(report.confidence, 'needs-info');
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
