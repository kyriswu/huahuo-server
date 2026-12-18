// Independent clients in OS processes. No model requests leave loopback.
import { createDependencies } from '../../src/plugins/dependencies.js';
import { buildApiServer } from '../../src/apps/api-server.js';
import { createJevService } from '../../src/modules/jev/service.js';
import { loadTestConfig } from '../sms-fixture.js';
import { testJwtEnv } from './jwt-fixture.js';
import type { Attempt } from '../../src/modules/tasks/execution.js';
import type { FastifyBaseLogger } from 'fastify';

const [role, url, scope, userId, sessionId, taskId] = process.argv.slice(2);
if ((role !== 'api-server' && role !== 'worker') || !url || !/^http:\/\/127\.0\.0\.1:\d+$/.test(url)
  || !userId || !sessionId || !taskId || !scope || !process.send) throw Error('TEST_FIXTURE_REQUIRED');
const database = role === 'api-server' ? process.env.TEST_DATABASE_API_URL : process.env.TEST_DATABASE_WORKER_URL;
if (!database || !/^\/huahuo_test_\w+$/.test(new URL(database).pathname) || new URL(database).hostname !== '127.0.0.1'
  || new URL(process.env.REDIS_QUEUE_URL!).hostname !== '127.0.0.1') throw Error('ISOLATED_TEST_REQUIRED');
const cfg = loadTestConfig(role, {
  ...testJwtEnv, APP_ENV: 'test', DATABASE_URL: database, APP_PUBLIC_BASE_URL: 'http://api.test',
  REDIS_QUEUE_URL: process.env.REDIS_QUEUE_URL, REDIS_CACHE_URL: process.env.REDIS_CACHE_URL,
  APP_TOKEN_SECRET: 'test-jev'.repeat(5), LOG_LEVEL: 'silent', TYPESAFE_API_KEY: 'fixture-' + process.pid,
  JEV_MODEL: 'jev-1.14.0', JEV_QUOTA_SCOPE: scope, JEV_RPS_LIMIT: '5', JEV_TPS_LIMIT: '2000',
  JEV_MAX_IN_FLIGHT: '2', JEV_TIMEOUT_MS: '10000',
});
const deps = createDependencies(cfg);
const jevFetch: typeof fetch = (_, init) => fetch(url, init);
const app = role === 'api-server' ? await buildApiServer({ config: cfg, dependencies: deps, jevFetch }) : undefined;
await app?.ready();
const client = !app && createJevService(deps.pool!, cfg, deps, { info() {}, warn() {} } as unknown as FastifyBaseLogger, jevFetch);
const headers = { 'x-huahuo-user-id': userId, 'x-huahuo-session-id': sessionId, 'x-huahuo-auth-method': 'bearer' };
const { rows: [task] } = await deps.pool!.query('SELECT * FROM tasks WHERE id=$1', [taskId]);
const attempt: Attempt = { task, owner: task.lease_owner, version: task.version, attempt: task.attempt_no };
await deps.check();
process.send('ready');
process.once('message', async () => {
  try {
    if (client) {
      const stale = await client.evaluateTask({ ...attempt, owner: userId }, {
        state: 'stale', questions: { ok: { type: 'noul', instructions: 'OK?' } },
      }).then(() => false, error => error.code === 'TASK_LEASE_LOST');
      if (!stale) throw Error('EXPECTED_STALE_LEASE_DENIAL');
    }
    await Promise.all([1, 200, 10].map(async size => {
      const input = { state: 'x'.repeat(size), questions: { ok: { type: 'noul', instructions: 'OK?' } } } as const;
      if (app) {
        const result = await app.inject({ method: 'POST', url: '/internal/v1/jev/evaluate', headers, payload: input });
        if (result.statusCode !== 200 || result.json().data.answers.ok.noul !== 0.9) throw Error(result.body);
      } else if (client) {
        const result = await client.evaluateTask(attempt, input);
        if (result.answers.ok.noul !== 0.9) throw Error('INVALID_ANSWER');
      }
    }));
  } finally {
    if (app) await app.close();
    else await deps.close();
    process.disconnect();
  }
});
