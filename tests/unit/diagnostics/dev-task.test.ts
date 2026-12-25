import { createHmac, createHash, randomUUID } from 'node:crypto';
import Fastify from 'fastify';
import { afterEach, expect, it, vi } from 'vitest';
import { devTarget, sendDevTask, taskForTurn } from '../../../src/modules/diagnostics/dev-task.js';
import type { AdminScope } from '../../../src/modules/admin/service.js';
import { registerDiagnosticRoutes } from '../../../src/modules/diagnostics/routes.js';
import type { InvestigationThreads } from '../../../src/modules/diagnostics/threads.js';
import type { DiagnosticService } from '../../../src/modules/diagnostics/service.js';
import type { AppConfig } from '../../../src/config/config.js';
import { DomainError } from '../../../src/lib/domain-error.js';
import type { DiagnosticSettings } from '../../../src/modules/diagnostics/config.js';

const settings: DiagnosticSettings = {
  environment: 'test', signingKey: 'd'.repeat(32), databaseUrl: '', lokiOrigin: '', harnessOrigin: '',
};
const scope: AdminScope = {
  adminId: randomUUID(), sessionId: randomUUID(), role: 'operator', username: 'tester', feishuSubject: 'tenant/ou_alice',
};
const env = { HARNESS_DEV_SIGNING_KEY: 's'.repeat(32), DIAGNOSTICS_DEV_ORIGIN: 'https://harness.example' };
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it('requires a separate key and a test Feishu identity', () => {
  expect(devTarget(settings, scope, env)?.serviceOrigin).toBe(env.DIAGNOSTICS_DEV_ORIGIN);
  expect(devTarget(settings, scope, { ...env, DIAGNOSTICS_DEV_SERVICE_ORIGIN: 'http://other.example' })).toBeUndefined();
  expect(devTarget(settings, { ...scope, feishuSubject: undefined }, env)).toBeUndefined();
  expect(devTarget({ ...settings, environment: 'production' }, scope, env)).toBeUndefined();
  expect(devTarget(settings, scope, { ...env, HARNESS_DEV_SIGNING_KEY: settings.signingKey })).toBeUndefined();
  expect(devTarget(settings, scope, { ...env, DIAGNOSTICS_DEV_ORIGIN: 'http://harness.example' })).toBeUndefined();
});

it('exports only bounded redacted excerpts and stable evidence references', () => {
  const owner = devTarget(settings, scope, env)!.owner;
  const turn = { id: randomUUID(), question: '录音卡转写失败，token=private', answer: '查看 https://example.org/log?secret=x\n手机号：13912345678' };
  const thread = randomUUID();
  const task = taskForTurn(owner, thread, turn, ['readCode']);
  expect(task.repositories).toEqual(['app', 'server', 'funasr']);
  expect(task.evidenceRefs).toHaveLength(1);
  expect(taskForTurn(owner, thread, turn, ['readCode'])).toEqual(task);
  expect(JSON.stringify(task)).not.toMatch(/private|example\.org|13912345678|ou_alice/);
  expect(() => taskForTurn(owner, thread, { ...turn, answer: undefined }, [])).toThrow('DIAGNOSTICS_TURN_UNAVAILABLE');
  expect(() => taskForTurn(owner, thread, { ...turn, answer: '已停止。' }, [])).toThrow('DIAGNOSTICS_TURN_UNAVAILABLE');
});

it('signs the exact JSON body and constructs the link from the configured origin', async () => {
  const taskId = randomUUID();
  const service = 'http://huahuo-harness.ns-applications.svc.cluster.local:4111';
  const target = devTarget(settings, scope, { ...env, DIAGNOSTICS_DEV_SERVICE_ORIGIN: service })!;
  const payload = taskForTurn(target.owner, randomUUID(), { id: randomUUID(), question: '同步', answer: '已定位' }, []);
  const request = vi.fn<(url: string, init: RequestInit) => Promise<Response>>()
    .mockResolvedValue(Response.json({ taskId, url: 'https://other.example' }));
  vi.stubGlobal('fetch', request);
  const result = await sendDevTask(target, payload, new AbortController().signal);
  const [url, init] = request.mock.calls[0]!;
  const headers = new Headers(init.headers);
  const path = '/api/harness/v1/dev/diagnostics';
  const digest = createHash('sha256').update(String(init.body)).digest('hex');
  const signed = ['POST', path, headers.get('x-dev-timestamp'), digest].join('\n');
  expect(headers.get('x-dev-signature')).toBe(createHmac('sha256', target.key).update(signed).digest('hex'));
  expect(url).toBe(service + path);
  expect(result.url).toBe(target.origin + '/admin#dev/' + taskId);
  expect(init.redirect).toBe('error');
  request.mockResolvedValueOnce(Response.json({ taskId: 'invalid' }));
  await expect(sendDevTask(target, payload, new AbortController().signal)).rejects.toThrow('DIAGNOSTICS_DEV_UNAVAILABLE');
});

it('requires CSRF, the original session and a fresh permission check before sending a turn', async () => {
  const app = Fastify();
  app.setErrorHandler((error, req, reply) => {
    const status = error instanceof DomainError ? error.statusCode : 500;
    reply.code(status).send({ success: false, error: {
      code: error instanceof DomainError ? error.code : 'INTERNAL_ERROR',
      message: 'failure', userMessageKey: 'fixture', retryable: false,
    }, traceId: req.id });
  });
  const turnId = randomUUID();
  const threadId = randomUUID();
  const taskId = randomUUID();
  const request = vi.fn().mockResolvedValue(Response.json({ taskId }));
  vi.stubGlobal('fetch', request);
  vi.stubEnv('HARNESS_DEV_SIGNING_KEY', env.HARNESS_DEV_SIGNING_KEY);
  vi.stubEnv('DIAGNOSTICS_DEV_ORIGIN', env.DIAGNOSTICS_DEV_ORIGIN);
  let current = { ...scope, canReadClientLogs: true };
  let revoke = false;
  const completedTurn = vi.fn(async (owner: AdminScope, id: string, turn: string) => {
    if (owner.sessionId !== scope.sessionId || id !== threadId || turn !== turnId)
      throw new DomainError(409, 'DIAGNOSTICS_TURN_UNAVAILABLE');
    if (revoke) current = { ...current, canReadClientLogs: false };
    return { turn: { id: turnId, question: '录音卡同步', answer: '查看同步队列' }, tools: ['readCode'] };
  });
  registerDiagnosticRoutes(app, {
    auth: async req => { if (req.headers.authorization !== 'fixture') throw new DomainError(401, 'ADMIN_UNAUTHORIZED'); },
    csrf: async req => { if (req.headers['x-csrf-token'] !== 'ok') throw new DomainError(403, 'CSRF_INVALID'); },
    scope: () => current,
  }, { appEnv: 'test' } as AppConfig, { settings } as DiagnosticService, { completedTurn } as unknown as InvestigationThreads);
  const url = '/admin/api/v1/diagnostics/threads/' + threadId + '/dev-tasks';
  const headers = { authorization: 'fixture', 'x-csrf-token': 'ok' };
  const submit = (auth: Record<string, string>) => app.inject({ method: 'POST', url, headers: auth, payload: { turnId } });
  try {
    expect((await submit({})).statusCode).toBe(401);
    expect((await submit({ authorization: 'fixture' })).statusCode).toBe(403);
    current = { ...current, sessionId: randomUUID() };
    expect((await submit(headers)).statusCode).toBe(409);
    current = { ...scope, canReadClientLogs: true };
    revoke = true;
    expect((await submit(headers)).statusCode).toBe(403);
    expect(request).not.toHaveBeenCalled();
    revoke = false;
    current = { ...scope, canReadClientLogs: true };
    const response = await submit(headers);
    expect(response.statusCode).toBe(200);
    expect(response.json().data.taskId).toBe(taskId);
    expect(request).toHaveBeenCalledTimes(1);
  } finally {
    await app.close();
  }
});
