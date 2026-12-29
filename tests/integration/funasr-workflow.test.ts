import { createHash, createHmac, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { Redis } from 'ioredis';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildApiServer } from '../../src/apps/api-server.js';
import { buildAdminServer } from '../../src/apps/admin.js';
import { createTaskWorkers } from '../../src/apps/worker.js';
import * as kbProfile from '../../src/modules/kb/profile.js';
import { mockKnowledgeIndex } from '../support/kb-index.js';
import { isolatedDatabaseFixture } from '../support/isolated-database.js';
import type { FunAsrCompute, FunComputeStatus } from '../../src/integrations/funasr-compute/index.js';
import type { AckNodePool, AckNodePoolSize } from '../../src/integrations/funasr-compute/ack-node-pool.js';
import { ComputeStatusCache } from '../../src/modules/processing-nodes/compute-status.js';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import * as storagePorts from '../../src/modules/storage/port.js';
import * as nativeAudio from '../../src/modules/tasks/local-audio-extraction.js';
import * as mediaDownload from '../../src/modules/tasks/video-download.js';
import * as voiceprintMatching from '../../src/modules/voiceprint/matching.js';
import * as voiceprintAudio from '../../src/modules/voiceprint/audio-clips.js';
import { voiceprintMatchTimeoutMs } from '../../src/modules/voiceprint/model.js';
import { VoiceprintRoster } from '../../src/modules/voiceprint/roster.js';
import type { Template } from '../../src/integrations/voiceprint/store.js';
import { voiceprintConnection, voiceprintMilvusClient } from '../../src/integrations/voiceprint/connection.js';
import { prepareVoiceprints, voiceprintTarget } from '../../src/integrations/voiceprint/schema.js';
import { DomainError } from '../../src/lib/domain-error.js';
import { FunAsrStore } from '../../src/modules/funasr/store.js';
import { asr } from 'tencentcloud-sdk-nodejs-asr';
import { AcsFunAsrPool, gpuWaitingQuery } from '../../src/modules/funasr/gpu-pool.js';
import { FunAsrNodePoolStore } from '../../src/modules/funasr/node-pool-store.js';
import { afterCommit } from '../../src/modules/identity/store.js';
import { hashPassword } from '../../src/modules/identity/crypto.js';
import { MockOssStorageAdapter } from '../support/oss-upload.js';
import { storageFor } from '../../src/modules/storage/port.js';
import { funAsrTaskKind, titleGenerationKind } from '../../src/modules/tasks/model.js';
import { QueuePublisher } from '../../src/modules/tasks/publisher.js';
import { createTaskScheduler } from '../../src/apps/task-workflows.js';
import { poolFor } from '../../src/plugins/dependencies.js';
import { loadTestConfig } from '../sms-fixture.js';
import { fixtureScopeHeaders, insertFixtureSession, insertFixtureUser, testJwtEnv } from './jwt-fixture.js';

const db = process.env.TEST_DATABASE_MIGRATION_URL;
const redis = process.env.REDIS_QUEUE_URL;
if (!db || new URL(db).hostname !== '127.0.0.1' || !/^\/huahuo_test_[a-z0-9_]+$/u.test(new URL(db).pathname)
  || !redis || new URL(redis).hostname !== '127.0.0.1' || Number(new URL(redis).pathname.slice(1)) < 10) {
  throw new Error('ISOLATED_TEST_DB_AND_REDIS_REQUIRED');
}
const databases = isolatedDatabaseFixture('asr');
let database: ReturnType<typeof databases.open> | undefined;
let migrateConfig: ReturnType<typeof loadTestConfig>;
let root: ReturnType<typeof poolFor>;
const apiToken = 'funasr-workflow-api-token';
const secret = 'funasr-workflow-test-fixture-secret-only';
const audio = Buffer.from('isolated ASR workflow audio fixture');
const firstSegment = '这是回调转写的测试。';
const secondSegment = '这是另一位说话人的内容。';
const cleanup: Array<() => Promise<unknown>> = [];
const fixtureDir = process.env.TEST_VOICEPRINT_FIXTURES;
const localMilvus = {
  MILVUS_ADDRESS: process.env.TEST_MILVUS_ADDRESS, MILVUS_USERNAME: process.env.TEST_MILVUS_USERNAME,
  MILVUS_PASSWORD: process.env.TEST_MILVUS_PASSWORD, MILVUS_TLS: process.env.TEST_MILVUS_TLS,
  VOICEPRINT_MILVUS_INDEX_TYPE: 'FLAT',
};

beforeAll(async () => {
  await databases.prepare();
  if (!fixtureDir) return;
  if (process.env.TEST_MILVUS_MODE !== 'local' || !/^127\.0\.0\.1:\d+$/u.test(localMilvus.MILVUS_ADDRESS ?? '')) {
    throw new Error('ISOLATED_VOICEPRINT_MILVUS_REQUIRED');
  }
  const client = voiceprintMilvusClient(voiceprintConnection(localMilvus));
  try {
    await client.connectPromise;
    await prepareVoiceprints(client, voiceprintTarget(localMilvus));
  } finally { await client.closeConnection(); }
}, 30_000);
beforeEach(async () => {
  database = databases.open();
  migrateConfig = loadTestConfig('migrate', { DATABASE_URL: database.url('MIGRATION') });
  root = poolFor(migrateConfig);
  // Capacity is deliberately global in production. Each test gets a fresh SQL database.
  expect((await root.query('SELECT count(*)::int AS n FROM funasr_jobs')).rows[0].n).toBe(0);
}, 15_000);
afterEach(async () => {
  const errors: unknown[] = [];
  for (const close of cleanup.splice(0).reverse()) {
    try { await close(); } catch (error) { errors.push(error); }
  }
  if (database) {
    try { await root.end(); } catch (error) { errors.push(error); }
    try { database.close(); } catch (error) { errors.push(error); }
    database = undefined;
  }
  if (errors.length) throw new AggregateError(errors, 'ASR_FIXTURE_CLEANUP_FAILED');
}, 20_000);
afterAll(() => databases.close(), 15_000);

function json(response: ServerResponse, status: number, value: unknown) {
  response.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
}

async function raw(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks);
}

async function deliverCallback(callbackUrl: string, eventId: string, result: Buffer, valid = true) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', secret).update(`${timestamp}.${eventId}.`, 'ascii').update(result).digest('hex');
  const reply = await fetch(callbackUrl, {
    method: 'POST', body: new Uint8Array(result), redirect: 'error', signal: AbortSignal.timeout(3000),
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-FunASR-Event-Id': eventId, 'X-FunASR-Timestamp': timestamp, 'X-FunASR-Signature': 'v1=' + (valid ? signature : '0'.repeat(64)),
    },
  });
  await reply.arrayBuffer();
  return reply.status;
}

async function listenFunAsr(handle: (request: IncomingMessage, response: ServerResponse) => Promise<unknown>) {
  let failure: unknown;
  const server = createServer((request, response) => {
    void handle(request, response).catch(error => {
      failure = error;
      json(response, 500, { detail: 'fixture assertion failed' });
    });
  });
  const base = await new Promise<string>((resolve, reject) => {
    server.once('error', reject).listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') return reject(new Error('LOOPBACK_REQUIRED'));
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
  cleanup.push(() => new Promise<void>((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  return { base, verify: () => { if (failure) throw failure; } };
}

async function fakeFunAsr(early: boolean, longRecording: boolean, expectedAudio: Buffer = audio,
  sampleSegments?: { start_ms: number; end_ms: number; speaker_id: string | null; text: string; timestamps_ms?: number[][] }[],
  voiceprintOptions?: { callbackDuringPoll: boolean; pendingAtDeadline: boolean }) {
  const taskId = 'task_' + randomUUID().replaceAll('-', '');
  const eventId = 'evt_' + randomUUID().replaceAll('-', '');
  const segments = sampleSegments ?? (longRecording ? Array.from({ length: 6000 }, (_, index) => ({
    start_ms: index * 3000, end_ms: (index + 1) * 3000,
    speaker_id: `speaker_${index % 2}`, text: `第 ${index + 1} 段原文。`,
  })) : [
    { start_ms: 0, end_ms: 2000, speaker_id: 'speaker_0', text: firstSegment },
    { start_ms: 2100, end_ms: 4523, speaker_id: 'speaker_1', text: secondSegment },
  ]);
  const originalText = segments.map(segment => segment.text).join('');
  const result = Buffer.from(JSON.stringify({
    task_id: taskId, event_id: eventId, status: 'succeeded', event: 'task.succeeded', error: null,
    result: {
      text: originalText, language: 'zh', duration_seconds: segments.at(-1)!.end_ms / 1000, processing_seconds: 0.83,
      segments, timestamps_ms: [], speakers: voiceprintOptions ? [
        { speaker_id: 'speaker_0', identity: { source: 'milvus', person_id: 'unverified', display_name: '上游姓名' } },
        { speaker_id: 'speaker_1', identity: { source: 'milvus', person_id: 'unverified_other' } },
      ] : longRecording ? [
        { speaker_id: 'speaker_1', identity: { source: 'milvus', person_id: 'person_123', display_name: '陈先生' } },
      ] : [],
    },
  }, null, 2) + '\n');
  const calls = {
    submitted: 0, resultRequests: [] as number[], acked: [] as unknown[], invalidCallback: 0, callback: 0,
    acceptanceAt: 0, callbackAt: 0,
  };
  const controls = { ackAvailable: true };
  let callbackUrl: string | undefined;
  async function deliver(valid = true) {
    if (!callbackUrl) throw new Error('FUNASR_CALLBACK_URL_REQUIRED');
    return deliverCallback(callbackUrl, eventId, result, valid);
  }
  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    if (request.method === 'GET' && request.url === '/readyz') return json(response, 200, { status: 'ready', device: 'cuda:0' });
    expect(request.headers.authorization).toBe('Bearer ' + apiToken);
    if (request.method === 'POST' && request.url === '/v1/tasks') {
      calls.submitted++;
      expect(request.headers['idempotency-key']).toEqual(expect.any(String));
      const multipart = await new Response(new Uint8Array(await raw(request)),
        { headers: { 'Content-Type': String(request.headers['content-type']) } }).formData();
      const upload = multipart.get('file') as File;
      expect(upload.type).toBe('audio/wav');
      // Compare the whole upload without enumerating millions of byte properties in the response handler.
      expect(Buffer.from(await upload.arrayBuffer()).equals(expectedAudio)).toBe(true);
      callbackUrl = String(multipart.get('callback_url'));
      expect(new URL(callbackUrl).pathname).toMatch(/^\/internal\/v1\/funasr\/callbacks\/[a-f0-9-]+$/u);
      if (early) {
        calls.invalidCallback = await deliver(false);
        calls.callback = await deliver();
        calls.callbackAt = Date.now();
      }
      calls.acceptanceAt = Date.now();
      return json(response, 202, { task_id: taskId, status: early ? 'succeeded' : 'queued' });
    }
    if (request.method === 'GET' && request.url === `/v1/tasks/${taskId}/result`) {
      calls.resultRequests.push(Date.now());
      if (voiceprintOptions?.pendingAtDeadline) return json(response, 409, { detail: 'Task has not finished' });
      if (voiceprintOptions?.callbackDuringPoll) {
        expect(await deliver()).toBeGreaterThanOrEqual(200);
        return json(response, 410, { detail: 'Result has been consumed and deleted' });
      }
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(result);
      return;
    }
    if (request.method === 'POST' && request.url === `/v1/tasks/${taskId}/ack`) {
      calls.acked.push(JSON.parse((await raw(request)).toString('utf8')));
      if (!controls.ackAvailable) return json(response, 503, { detail: 'Fixture ACK outage' });
      return json(response, 200, { task_id: taskId, event_id: eventId, acknowledged: true, consumed_by: 'ack' });
    }
    throw new Error('UNEXPECTED_FUNASR_REQUEST:' + request.method + ':' + request.url);
  };
  return { ...await listenFunAsr(handle), calls, controls, deliver, eventId, originalText };
}

function fakeAckNodePool(initial: AckNodePoolSize) {
  let size = initial;
  const changes: AckNodePoolSize[] = [];
  return {
    changes,
    async describe() { return { desiredSize: size, totalNodes: size, state: 'active' }; },
    async setDesiredSize(desiredSize: AckNodePoolSize) {
      changes.push(desiredSize);
      size = desiredSize;
    },
  } satisfies AckNodePool & { changes: AckNodePoolSize[] };
}

async function fakeCpuFunAsr(pool: AckNodePool, device = 'cpu', firstReceipt?: Promise<void>,expectedAudio=audio) {
  const controls = { resultBarrier: undefined as Promise<void> | undefined, device, model: 'Fun-ASR-Nano-2512', capacity: 1, retryAfterSeconds: 0, loseReceiptOnce: false, callbackBeforeReceipt: false,
    proxyMissing: false, resultAvailable: false, resultConsumed: false, ackAvailable: true, failTranscription: false };
  const calls = {
    ready: 0, submissions: [] as { key: string; callbackUrl: string; at: number }[],
    results: [] as { taskId: string; status: number }[], acknowledgments: [] as string[],
    earlyCallbacks: [] as number[], receipts: [] as string[],
  };
  const originalText = firstSegment;
  function createTask(key: string, callbackUrl: string) {
    const taskId = 'task_' + randomUUID().replaceAll('-', '');
    const eventId = 'evt_' + randomUUID().replaceAll('-', '');
    return {
      key, taskId, eventId, callbackUrl, callbackConfirmed: false, ackConfirmed: false, failed: controls.failTranscription,
      result: Buffer.from(JSON.stringify({
        task_id: taskId, event_id: eventId, ...(controls.failTranscription ? {
          status: 'failed', event: 'task.failed', result: null, error: { code: 'decode_failed', message: 'Fixture could not decode the audio' },
        } : { status: 'succeeded', event: 'task.succeeded', error: null,
          result: { text: originalText, duration_seconds: 4.523, processing_seconds: 0.5, language: 'zh',
          segments: [{ start_ms: 0, end_ms: 4523, text: originalText, speaker_id: null }] },
        }),
      })),
    };
  }
  const accepted: ReturnType<typeof createTask>[] = [];
  const processStore = new Map<string, ReturnType<typeof createTask>>();
  const providerMissing = 'Task not found; tasks are not restored after a service restart';
  const http = await listenFunAsr(async (request, response) => {
    const poolSnapshot = await pool.describe();
    if (request.method === 'GET' && request.url === '/readyz') {
      calls.ready++;
      return poolSnapshot.totalNodes === 0 ? json(response, 503, { detail: 'Models are not ready' })
        : json(response, 200, { status: 'ready', device: controls.device, asr_model: controls.model, max_concurrency: controls.capacity });
    }
    expect(poolSnapshot.desiredSize).toBe(1);
    expect(controls.device).toBe(device);
    expect(request.headers.authorization).toBe('Bearer ' + apiToken);
    if (request.method === 'POST' && request.url === '/v1/tasks') {
      const multipart = await new Response(new Uint8Array(await raw(request)), {
        headers: { 'Content-Type': String(request.headers['content-type']) },
      }).formData();
      expect(Buffer.from(await (multipart.get('file') as File).arrayBuffer())).toEqual(expectedAudio);
      const key = String(request.headers['idempotency-key']);
      const callbackUrl = String(multipart.get('callback_url'));
      expect(new URL(callbackUrl).pathname).toMatch(/^\/internal\/v1\/funasr\/callbacks\/[a-f0-9-]+$/u);
      calls.submissions.push({ key, callbackUrl, at: Date.now() });
      if (controls.retryAfterSeconds) {
        response.setHeader('Retry-After', String(controls.retryAfterSeconds));
        controls.retryAfterSeconds = 0;
        return json(response, 429, { detail: 'Task capacity is full' });
      }
      let task = Array.from(processStore.values()).find(current => current.key === key);
      if (task) expect(task.callbackUrl).toEqual(callbackUrl);
      else {
        task = createTask(key, callbackUrl);
        processStore.set(task.taskId, task);
        accepted.push(task);
      }
      if (calls.submissions.length === 1) await firstReceipt;
      if (controls.callbackBeforeReceipt) {
        controls.callbackBeforeReceipt = false;
        calls.earlyCallbacks.push(await deliverCallback(task.callbackUrl, task.eventId, task.result));
      }
      if (controls.loseReceiptOnce) {
        controls.loseReceiptOnce = false;
        return response.destroy();
      }
      calls.receipts.push(task.taskId);
      return json(response, 202, { task_id: task.taskId, status: 'queued' });
    }
    const [, taskId, operation] = /^\/v1\/tasks\/(task_[a-f0-9]{32})\/(result|ack)$/u.exec(request.url ?? '') ?? [];
    if (!taskId) throw new Error(`Unexpected loopback FunASR request ${request.method} ${request.url}`);
    const task = processStore.get(taskId);
    if (request.method === 'GET' && operation === 'result') {
      if (!task) {
        calls.results.push({ taskId, status: 404 });
        return json(response, 404, { detail: controls.proxyMissing ? 'Not Found' : providerMissing });
      }
      if (controls.resultConsumed || task.callbackConfirmed || task.ackConfirmed) {
        calls.results.push({ taskId, status: 410 });
        return json(response, 410, { detail: 'Result has been consumed and deleted' });
      }
      if (!controls.resultAvailable) {
        calls.results.push({ taskId, status: 409 });
        return json(response, 409, { detail: 'Task has not finished' });
      }
      calls.results.push({ taskId, status: 200 });
      if (controls.resultBarrier) {
        const barrier = controls.resultBarrier;
        controls.resultBarrier = undefined;
        await barrier;
        if (response.destroyed) return;
      }
      return response.writeHead(200, { 'Content-Type': 'application/json' }).end(task.result);
    }
    if (request.method !== 'POST' || operation !== 'ack') throw new Error(`Unexpected method ${request.method} for ${operation}`);
    if (!task) return json(response, 404, { detail: providerMissing });
    expect(JSON.parse((await raw(request)).toString('utf8'))).toEqual({ event_id: task.eventId });
    const receipt = await root.query(`SELECT j.event_id,j.task_id,t.transcription_id,j.error_code,
      CASE WHEN j.ack_pool_key IS NULL THEN j.submission_id ELSE j.task_id END AS request_key FROM funasr_jobs j
      LEFT JOIN content_asset_audio_transcripts t ON j.task_id=t.transcription_id WHERE j.remote_task_id=$1`, [taskId]);
    const localTaskId=receipt.rows[0]?.task_id;
    expect(receipt.rows).toEqual([{ event_id: task.eventId, task_id: localTaskId, request_key: task.key,
      transcription_id: task.failed ? null : localTaskId, error_code: task.failed ? 'FUNASR_TRANSCRIPTION_FAILED' : null }]);
    calls.acknowledgments.push(task.eventId);
    if (!controls.ackAvailable) return json(response, 503, { detail: 'Fixture ACK outage' });
    task.ackConfirmed = true;
    return json(response, 200, { task_id: taskId, event_id: task.eventId, acknowledged: true,
      consumed_by: task.callbackConfirmed ? 'callback' : 'ack' });
  });
  return { ...http, controls, calls, accepted, originalText,
    restart: () => processStore.clear(),
    async deliver(task: ReturnType<typeof createTask>) {
      const status = await deliverCallback(task.callbackUrl, task.eventId, task.result);
      if (status >= 200 && status < 300) task.callbackConfirmed = true;
      return status;
    },
  };
}

async function workflow(early: boolean, longRecording = false) {
  return startWorkflow(await fakeFunAsr(early, longRecording));
}

interface WorkflowOptions {
  agentOrigin?: string; replicas?: number; cap?: number; idleMs?: number; video?: Buffer; linkMedia?: boolean;
  voiceprintEnv?: Record<string, string | undefined>; sample?: Buffer; gpuCompute?: FunAsrCompute; gpuCallbacks?: boolean;
  maxComputePods?: number; acsCpu?: boolean; taskCredits?: number; assetIndexing?: boolean;
  tianlai?: boolean;
}
interface WorkflowProvider { base: string; originalText: string; verify(): void }

async function mediaTitleTasks(userId: string) {
  return (await root.query<{id:string}>('SELECT id FROM tasks WHERE user_id=$1 AND kind=$2',[userId,titleGenerationKind])).rows;
}

async function transcriptIndexIntents(userId: string) {
  const { rows } = await root.query(`SELECT b.source_revision, t.state, o.status AS intent_status
    FROM tasks t
    JOIN task_inputs i ON i.id=t.input_id AND i.user_id=t.user_id
    LEFT JOIN kb_content_asset_hybrid_builds b ON b.id::text=(i.body::jsonb->>'buildId')
    LEFT JOIN task_outbox o ON o.task_id=t.id
    WHERE t.kind='kb.content-asset-index' AND t.user_id=$1
    ORDER BY b.created_at`, [userId]);
  return rows;
}

async function setupWorkflow<T extends WorkflowProvider>(funasr: T, ackNodePool?: AckNodePool, options: WorkflowOptions = {}) {
  if (options.assetIndexing) {
    const { rows: [previous] } = await root.query('SELECT "values" FROM runtime_configuration WHERE singleton=true');
    await root.query(`UPDATE runtime_configuration SET "values"="values"||'{"features.contentAssetIndexing":true}'::jsonb,
      revision=revision+1 WHERE singleton=true`);
    cleanup.push(() => root.query('UPDATE runtime_configuration SET "values"=$1,revision=revision+1 WHERE singleton=true',
      [JSON.stringify(previous!.values)]));
  }
  const storageRoot = await mkdtemp(join(tmpdir(), 'huahuo-funasr-workflow-'));
  cleanup.push(() => rm(storageRoot, { recursive: true, force: true }));
  const oss = options.video || options.linkMedia || options.tianlai ? new MockOssStorageAdapter(storageRoot, 1024 ** 3) : undefined;
  if (oss) {
    const stub = vi.spyOn(storagePorts, 'storageFor').mockReturnValue(oss);
    cleanup.push(async () => { stub.mockRestore(); });
  }
  const env = {
    ...testJwtEnv, APP_ENV: 'test', LOG_LEVEL: 'silent', REDIS_KEY_PREFIX: 'funasr-workflow-' + randomUUID(),
    REDIS_QUEUE_URL: redis, REDIS_CACHE_URL: process.env.REDIS_CACHE_URL,
    APP_TOKEN_SECRET: 'funasr-workflow-test-app-token-secret',
    APP_PUBLIC_BASE_URL: 'http://127.0.0.1:3000',
    STORAGE_DRIVER: oss ? 'aliyun-oss' : 'local', STORAGE_LOCAL_ROOT: storageRoot,
    ...(oss && { STORAGE_ALIYUN_OSS_BUCKET: 'fixture-assets', STORAGE_ALIYUN_OSS_ENDPOINT: 'https://oss-cn-beijing.aliyuncs.com' }),
    PROCESSING_NODES_CLOUD_CONTROL_ENABLED: 'false',
    ...(options.assetIndexing && { RAG_PROVIDER_MODE:'mock', ALLOW_MOCK_PROVIDERS:'true' }),
    WORKER_QUEUES: ['transcription','extraction',...(options.agentOrigin?['generation']:[]),...(options.assetIndexing?['indexing']:[])].join(','),
    HUAHUO_AGENT_BASE_URL: options.agentOrigin,
    FUNASR_COMPUTE_PROVIDER: 'fixed', FUNASR_COMPUTE_FIXED_BASE_URL: funasr.base,
    FUNASR_CALLBACK_WAIT_MS: '1000', FUNASR_UPLOAD_TIMEOUT_MS: '5000', FUNASR_IDLE_MS: String(options.idleMs ?? 1000),
    ...(options.taskCredits===undefined?{}:{BILLING_MODE:'development',FUNASR_TASK_CREDITS:String(options.taskCredits)}),
    ...options.voiceprintEnv,
    ...(ackNodePool && {
      FUNASR_COMPUTE_PROVIDER: 'ack-cpu', FUNASR_ACK_SCALING_ENABLED: 'true', FUNASR_ACK_REGION_ID: 'cn-beijing',
      FUNASR_ACK_CLUSTER_ID: `c${randomUUID().replaceAll('-', '')}`,
      FUNASR_ACK_NODE_POOL_ID: `np${randomUUID().replaceAll('-', '')}`,
      FUNASR_ACK_BASE_URL: funasr.base,
      ...(options.cap !== undefined && { FUNASR_ACK_SUBMISSION_CONCURRENCY: String(options.cap) }),
      FUNASR_COMPUTE_STARTUP_TIMEOUT_SECONDS: '60',
    }),
    ...(options.gpuCompute && {
      FUNASR_COMPUTE_PROVIDER: 'acs', ...(ackNodePool && { FUNASR_COMPUTE_FALLBACK: 'ack-cpu' }),
      FUNASR_COMPUTE_IMAGE: 'registry.test/nano@sha256:' + 'a'.repeat(64),
      FUNASR_COMPUTE_KUBE_API_URL: 'https://kube.test:6443', FUNASR_COMPUTE_KUBE_CA_FILE: '/run/test/ca.crt',
      FUNASR_COMPUTE_KUBE_TOKEN_FILE: '/run/test/token', FUNASR_COMPUTE_NAMESPACE: 'funasr-gpu',
      FUNASR_COMPUTE_API_SECRET_NAME: 'funasr', FUNASR_COMPUTE_IMAGE_PULL_SECRET_NAME: 'regcred',
      FUNASR_COMPUTE_POD_CIDRS: '172.16.0.0/16',
      ...(options.maxComputePods !== undefined && { FUNASR_COMPUTE_MAX_PODS: String(options.maxComputePods) }),
      ...(options.acsCpu && { FUNASR_COMPUTE_CPU_IMAGE: 'registry.test/nano-cpu@sha256:' + 'b'.repeat(64) }),
    }),
  };
  const apiConfig = loadTestConfig('api-server', {
    ...env, DATABASE_URL: database!.url('API'), FUNASR_CALLBACK_SECRET: secret,
  });
  const api = await buildApiServer({ config: apiConfig });
  cleanup.push(() => api.close());
  const callbackOrigin = await api.listen({ port: 0, host: '127.0.0.1' });
  const workerEnv = (replica: number, origin = callbackOrigin) => ({
    ...(options.tianlai && { TENCENT_TIANLAI_ENABLED: 'true', TENCENT_TIANLAI_SECRET_ID: 'fixture',
      TENCENT_TIANLAI_SECRET_KEY: 'fixture', TENCENT_TIANLAI_HOTWORDS: '花火|5' }),
    ...env, DATABASE_URL: database!.url('WORKER'), REDIS_KEY_PREFIX: `${env.REDIS_KEY_PREFIX}-${replica}`,
    FUNASR_API_TOKEN: apiToken, FUNASR_COMPUTE_CALLBACK_ORIGIN: options.gpuCompute && !options.gpuCallbacks ? 'http://127.0.0.1:1' : origin,
    ...(options.gpuCompute && { FUNASR_ACK_CALLBACK_ORIGIN: origin }),
    ...(options.linkMedia && { JUSTONE_API_TOKEN: 'fixture-link-provider' }),
  });
  const workerConfig = (replica: number, origin?: string) => loadTestConfig('worker', workerEnv(replica, origin));
  const schedulerConfig = loadTestConfig('scheduler', { ...env, DATABASE_URL: database!.url('SCHEDULER') });
  const configs = Array.from({ length: options.replicas ?? 1 }, (_, index) => workerConfig(index));
  const workerPools = configs.map(config => poolFor(config)), schedulerPool = poolFor(schedulerConfig);
  cleanup.push(() => Promise.all([...workerPools.map(pool => pool.end()), schedulerPool.end()]));
  const cache = ackNodePool ? new Redis(configs[0]!.redisCacheUrl, { lazyConnect: true, maxRetriesPerRequest: 0 }) : undefined;
  if (cache) {
    cache.on('error', () => undefined);
    cleanup.push(async () => cache.disconnect());
    await cache.connect();
  }
  const statusCaches = configs.map(config => new ComputeStatusCache(config.queuePrefix, cache));
  const computeStatus = statusCaches[0]!;
  // Different Redis prefixes target each replica deterministically. Their task rows and node-pool lock stay shared.
  const publishers = configs.map(config => new QueuePublisher(config));
  cleanup.push(() => Promise.all(publishers.map(publisher => publisher.close())));
  const scheduler = createTaskScheduler(schedulerPool, publishers[0]!,undefined,1000);
  const createWorkers = (replica: number, origin?: string) => createTaskWorkers(workerPools[replica]!,
    origin ? workerConfig(replica, origin) : configs[replica]!, undefined, undefined, { ackNodePool, cache, funAsrCompute: options.gpuCompute });
  const workers = configs.map((_, replica) => createWorkers(replica));
  cleanup.push(() => Promise.all(workers.map(worker => worker.close())));
  await vi.waitFor(() => expect(workers.every(worker => worker.healthy())).toBe(true), { timeout: 5000 });

  async function audioResource(userId: string, sample: Buffer): Promise<string> {
    const resourceId = randomUUID(), objectKey = randomUUID();
    const stored = await storageFor(apiConfig).put(objectKey, Readable.from([sample]), 'audio/wav', sample.length);
    await root.query(`INSERT INTO resources(resource_id,user_id,file_name,mime_type,size_bytes,object_key,object_version,storage_driver,storage_bucket,status)
      VALUES($1,$2,'voice.wav','audio/wav',$3,$4,$5,$6,$7,'ready')`,
    [resourceId,userId,sample.length,objectKey,stored.version,apiConfig.storageDriver,apiConfig.storageAliyunOss?.bucket ?? null]);
    return resourceId;
  }

  async function enqueue() {
    const userId = await insertFixtureUser(root);
    const bearer = await insertFixtureSession(root, userId);
    const headers = fixtureScopeHeaders(bearer);
    const resourceId = await audioResource(userId, options.sample ?? audio);
    const created = await api.inject({
      method: 'POST', url: '/api/v1/content-assets', headers: { ...headers, 'idempotency-key': randomUUID() },
      payload: { title: '测试录音', sourceKind: 'home_upload', assetKind: 'audio', parts: { raw: '' }, resourceRefs: [{ resourceId, usage: 'original' }] },
    });
    expect(created.statusCode, created.body).toBe(200);
    const { contentAssetId } = created.json<{ data: { contentAssetId: string } }>().data;
    const assetPath = `/api/v1/content-assets/${contentAssetId}`;
    const processing = await api.inject({ method: 'GET', url: assetPath, headers });
    expect(processing.statusCode, processing.body).toBe(200);
    expect(processing.json().data).toMatchObject({ assetKind: 'audio', contentStatus: 'processing', content: null });
    const tasks = await root.query<{ id: string }>('SELECT id FROM tasks WHERE user_id=$1 AND kind=$2', [userId, funAsrTaskKind]);
    expect(tasks.rows).toHaveLength(1);
    return { headers, assetPath, contentAssetId, resourceId, userId, taskId: tasks.rows[0]!.id };
  }
  async function submitVideo(source: Buffer, storage: MockOssStorageAdapter) {
    const userId = await insertFixtureUser(root);
    const headers = fixtureScopeHeaders(await insertFixtureSession(root, userId));
    const post = (url: string, payload: Record<string, unknown>, key: string = randomUUID()) =>
      api.inject({ method: 'POST', url, headers: { ...headers, 'idempotency-key': key }, payload });
    const token = await post('/api/v1/media/upload-token', { fileName: 'sample.mp4', mimeType: 'video/mp4', sizeBytes: source.length });
    expect(token.statusCode, token.body).toBe(200);
    const upload = token.json().data;
    await storage.uploadPart(upload.uploadUrl, source, upload.headers);
    const receipt = await post(`/api/v1/media/uploads/${upload.uploadId}/complete`, {});
    expect(receipt.statusCode, receipt.body).toBe(200);
    const payload = { sourceKind: 'home_upload', videoResourceId: receipt.json().data.resource.resourceId };
    const other = fixtureScopeHeaders(await insertFixtureSession(root, await insertFixtureUser(root)));
    const denied = await api.inject({ method: 'POST', url: '/api/v1/video-transcriptions',
      headers: { ...other, 'idempotency-key': randomUUID() }, payload });
    expect(denied.statusCode).toBe(404);
    const key = randomUUID();
    const created = await post('/api/v1/video-transcriptions', payload, key);
    expect(created.statusCode, created.body).toBe(202);
    const { contentAssetId, taskId: prepareId } = created.json().data;
    expect((await post('/api/v1/video-transcriptions', payload, key)).json().data).toEqual(created.json().data);
    const assetPath = `/api/v1/content-assets/${contentAssetId}`;
    const pending = await api.inject({ method: 'GET', url: assetPath, headers });
    expect(pending.json().data).toMatchObject({ title: 'sample.mp4', contentStatus: 'processing', processing: { stage: 'preparing_audio' } });
    await dispatchDue(prepareId);
    await vi.waitFor(async () => {
      const { rows } = await root.query('SELECT state,error_code FROM tasks WHERE id=$1', [prepareId]);
      expect(rows[0]).toEqual({ state: 'succeeded', error_code: null });
    }, { timeout: 10000 });
    const jobs = await root.query('SELECT task_id,resource_id FROM funasr_jobs WHERE asset_id=$1', [contentAssetId]);
    expect(jobs.rows).toHaveLength(1);
    expect(jobs.rows[0].resource_id).not.toBe(payload.videoResourceId);
    return { headers, assetPath, contentAssetId, userId, resourceId: String(jobs.rows[0].resource_id), taskId: String(jobs.rows[0].task_id) };
  }

  async function dispatchIfDue(taskId: string, replica = 0, expectedAttempt?:number) {
    // Keep this fixture's targeted delivery order and let PostgreSQL decide due time.
    // A worker can miss an already published wake-up, e.g. after a clock rollback.
    const prioritize = () => root.query(`UPDATE task_outbox o SET available_at=(
      SELECT least(now(), min(available_at))-interval '10 seconds'
      FROM task_outbox WHERE status IN ('pending','delivering')
    ) FROM tasks t WHERE o.task_id=t.id AND t.id=$1 AND o.status='pending'
      AND o.available_at<=now() AND t.available_at<=now()
      AND ($2::integer IS NULL OR t.attempt_no=$2) RETURNING o.id`, [taskId,expectedAttempt??null]);
    let due = await prioritize();
    if (!due.rowCount) {
      const possibleLoss = await root.query(`SELECT 1 FROM tasks t WHERE t.id=$1 AND t.available_at<=now()
        AND (t.lease_until IS NULL OR t.lease_until<now()) AND t.state IN ('queued','retry_scheduled','waiting_external','reconciling','cancel_requested')
        AND ($2::integer IS NULL OR t.attempt_no=$2)
        AND NOT EXISTS (SELECT 1 FROM task_outbox o WHERE o.task_id=t.id AND
          (o.status IN ('pending','delivering') OR o.sent_at>now()-interval '1 second'))`, [taskId,expectedAttempt??null]);
      if (!possibleLoss.rowCount) return false;
      await scheduler.recover();
      due = await prioritize();
      if (!due.rowCount) return false;
    }
    const delivery = await scheduler.claim();
    if (!delivery) return false;
    expect(delivery.task_id).toBe(taskId);
    await publishers[replica]!.publish(delivery!);
    await scheduler.acknowledge(delivery!);
    return true;
  }
  async function dispatchDue(taskId: string, replica = 0) {
    // A newly accepted task is due on the persisted clock. Do not assume that
    // two different transactions observe strictly increasing wall time.
    await vi.waitFor(async () => expect(await dispatchIfDue(taskId,replica)).toBe(true),
      {timeout:5000,interval:50});
  }
  async function makeDue(taskId: string, expectedAttempt?:number) {
    // Explicitly advance a persisted, released continuation into the past.
    // A test's deliberate advance remains due if the database wall clock briefly moves back.
    await root.query(`WITH due AS (
      UPDATE tasks SET available_at=now()-interval '10 seconds' WHERE id=$1 AND state IN ('queued','waiting_external','reconciling')
        AND ($2::integer IS NULL OR attempt_no=$2)
        AND EXISTS(SELECT 1 FROM task_outbox WHERE task_id=$1 AND status='pending') RETURNING id
    ), poll AS (UPDATE funasr_jobs SET poll_at=now()-interval '10 seconds' FROM due WHERE task_id=due.id AND poll_at IS NOT NULL)
      UPDATE task_outbox SET available_at=now()-interval '10 seconds' FROM due WHERE task_id=due.id AND status='pending'`, [taskId,expectedAttempt??null]);
  }
  async function dispatchClaimed(taskId:string,replica=0) {
    const attemptNo=async()=>(await root.query<{attempt_no:number}>('SELECT attempt_no FROM tasks WHERE id=$1',[taskId])).rows[0]!.attempt_no;
    const previous=await attemptNo();
    // This fixture has no periodic Scheduler process. Keep driving redelivery until
    // the intended persisted attempt has really been claimed, including after a clock rollback.
    await vi.waitFor(async()=>{
      if(await attemptNo()===previous){
        await makeDue(taskId,previous);
        await dispatchIfDue(taskId,replica,previous);
      }
      expect(await attemptNo()).toBeGreaterThan(previous);
    },{timeout:8000,interval:50});
  }
  async function state(taskId: string) {
    return (await root.query<{ state: string }>('SELECT state FROM tasks WHERE id=$1', [taskId])).rows[0]?.state;
  }
  async function finish({ taskId, assetPath, headers, resourceId }: Awaited<ReturnType<typeof enqueue>>) {
    await vi.waitFor(async () => {
      funasr.verify();
      await dispatchIfDue(taskId);
      expect(await state(taskId)).toBe('succeeded');
    }, { timeout: options.voiceprintEnv ? 20_000 : 6000, interval: 50 });
    const detail = await api.inject({ method: 'GET', url: assetPath, headers });
    expect(detail.statusCode, detail.body).toBe(200);
    expect(detail.json().data).toMatchObject({
      assetKind: 'audio', contentStatus: 'ready', resourceRefs: options.video
        ? [{usage:'source-video'},{resourceId,usage:'original'}] : [{resourceId,usage:'original'}],
      content: {
        text: expect.any(String), format: 'text', resources: [{ resourceId, mimeType: 'audio/wav', usage: 'original' }],
        transcription: { transcriptionId: taskId, contentRevision: expect.any(String), durationMs: expect.any(Number), language: 'zh' },
      },
    });
    expect((await root.query('SELECT id FROM task_results WHERE task_id=$1', [taskId])).rows).toHaveLength(1);
    const raw = (await api.inject({url: assetPath + '/parts/raw', headers})).json().data;
    expect(detail.json().data.rawPartRevisionId).toBe(raw.partRevisionId);
    expect(raw.contentMarkdown).toBe(funasr.originalText);
    return raw.partRevisionId as string;
  }
  async function restartWorker(origin?: string) {
    await workers[0]!.close();
    workers[0] = createWorkers(0, origin);
    await vi.waitFor(() => expect(workers[0]!.healthy()).toBe(true), { timeout: 5000 });
  }
  async function runWorkerProcess(uploadMs: number) {
    await workers[0]!.close();
    const listener = createServer();
    await new Promise<void>(resolve => listener.listen(0, '127.0.0.1', resolve));
    const address = listener.address();
    if (!address || typeof address === 'string') throw new Error('LOOPBACK_REQUIRED');
    await new Promise<void>(resolve => listener.close(() => resolve()));
    const child = spawn(process.execPath, ['--import', 'tsx', 'src/entrypoints/worker.ts'], {
      env: { PATH: process.env.PATH, HOME: process.env.HOME, ...workerEnv(0), METRICS_ENABLED: 'false',
        HOST: '127.0.0.1', PORT: String(address.port), TASK_LEASE_MS: '1500', FUNASR_UPLOAD_TIMEOUT_MS: String(uploadMs) },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let failure = '';
    child.stderr.on('data', (chunk: Buffer) => { failure += chunk.toString(); });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once('error', reject);
      child.once('exit', (code, signal) => resolve({ code, signal }));
    });
    cleanup.push(async () => { if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL'); await exited; });
    await vi.waitFor(async () => {
      expect(child.exitCode, failure.match(/(?:Error|INVALID_CONFIG): ?[\w.: -]+/u)?.[0]).toBeNull();
      const ready = await fetch(`http://127.0.0.1:${address.port}/health/ready`, { signal: AbortSignal.timeout(1000) });
      await ready.arrayBuffer();
      expect(ready.ok).toBe(true);
    }, { timeout: 10_000, interval: 100 });
    return { child, exited };
  }
  async function waitForIdleRelease(taskId: string) {
    await vi.waitFor(async () => {
      const allocation = await root.query<{ provider: string; state: string }>(`SELECT a.provider,a.state
        FROM funasr_jobs j JOIN funasr_allocations a ON a.id=j.allocation_id WHERE j.task_id=$1`, [taskId]);
      expect(allocation.rows).toEqual([{ provider: 'fixed', state: 'released' }]);
    }, { timeout: 6000 });
  }
  return { api, callbackOrigin, oss, funasr, enqueue, audioResource, submitVideo, state, finish, dispatchIfDue, dispatchDue, dispatchClaimed, makeDue,
    restartWorker, runWorkerProcess, scheduler, waitForIdleRelease, computeStatus, statusCaches };
}

async function startWorkflow<T extends WorkflowProvider>(funasr: T, ackNodePool?: AckNodePool, options: WorkflowOptions = {}) {
  const env = await setupWorkflow(funasr, ackNodePool, options);
  const initial = options.video && env.oss ? await env.submitVideo(options.video, env.oss) : await env.enqueue();
  return { ...env, ...initial,
    dispatchIfDue: (id = initial.taskId, replica = 0) => env.dispatchIfDue(id, replica),
    dispatchDue: (id = initial.taskId, replica = 0) => env.dispatchDue(id, replica),
    dispatchClaimed: (id = initial.taskId, replica = 0) => env.dispatchClaimed(id, replica),
    makeDue: (id = initial.taskId) => env.makeDue(id), state: (id = initial.taskId) => env.state(id),
    finish: (task = initial) => env.finish(task), waitForIdleRelease: () => env.waitForIdleRelease(initial.taskId),
  };
}

async function expectVoiceprintProcessing(scenario: Awaited<ReturnType<typeof startWorkflow>>) {
  const { api, assetPath, headers, contentAssetId, taskId } = scenario;
  const detail = await api.inject({ url: assetPath, headers });
  expect(detail.statusCode, detail.body).toBe(200);
  const data = detail.json().data;
  expect(data.contentStatus).toBe('processing');
  expect(data.content?.transcription ?? null).toBeNull();
  expect(data.content?.text ?? null).toBeNull();
  if (data.processing) expect(data.processing.stage).toBe('transcribing');
  const list = await api.inject({ url: '/api/v1/content-assets', headers, query: { assetKind: 'audio' } });
  expect(list.statusCode, list.body).toBe(200);
  expect(list.json().data.items).toContainEqual(expect.objectContaining({contentAssetId,contentStatus:'processing'}));
  const transcript = await api.inject({ url: assetPath+'/transcription', headers });
  expect(transcript.json().data).toMatchObject({contentStatus:'processing',transcriptionId:null,text:null});
  expect((await api.inject({ url: assetPath+'/transcription/text', headers })).statusCode).toBe(404);
  expect((await api.inject({ url: assetPath+'/parts/raw', headers })).json().data.contentMarkdown).toBe('');
  const task = await api.inject({ url: '/api/v1/tasks/'+taskId, headers });
  expect(task.statusCode, task.body).toBe(200);
  expect(['running','waiting_external','reconciling']).toContain(task.json().data.task.state);
  expect((await root.query('SELECT 1 FROM content_asset_audio_transcripts WHERE transcription_id=$1',[taskId])).rowCount).toBe(0);
}

describe('ASR Worker handover on the same Redis queue', () => {
  it('waits for persisted availability when the first dispatch observes a time before enqueue',async()=>{
    const provider=await fakeCpuFunAsr(fakeAckNodePool(1), 'cuda:0');
    const scenario=await startWorkflow(provider);
    // A clock rollback after creation makes the already stored timestamps temporarily future.
    await root.query(`WITH shifted AS (
      UPDATE tasks SET available_at=clock_timestamp()+interval '1 minute' WHERE id=$1 RETURNING id,available_at
    ) UPDATE task_outbox o SET available_at=s.available_at FROM shifted s WHERE o.task_id=s.id`,[scenario.taskId]);
    expect(await scenario.dispatchIfDue()).toBe(false);
    await Promise.all([scenario.dispatchDue(),new Promise(resolve=>setTimeout(resolve,150)).then(()=>scenario.makeDue())]);
    await vi.waitFor(async()=>{
      await scenario.dispatchIfDue();
      expect(provider.accepted).toHaveLength(1);
    },{timeout:5000});
    expect(await provider.deliver(provider.accepted[0]!)).toBe(204);
    await scenario.finish();
  },20000);

  it.each(['drain', 'stuck-upload', 'lost-202', 'saved-callback'])('completes once after %s and keeps processing the queue', async mode => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const provider = await fakeCpuFunAsr(fakeAckNodePool(1), 'cuda:0', held);
    const scenario = await startWorkflow(provider);
    const { child, exited } = await scenario.runWorkerProcess(mode === 'stuck-upload' ? 3000 : 15_000);
    cleanup.push(async () => release());
    await scenario.dispatchDue();
    await vi.waitFor(() => expect(provider.accepted).toHaveLength(1), { timeout: 5000 });
    const original = provider.accepted[0]!;
    if (mode === 'saved-callback') expect(await provider.deliver(original)).toBe(204);
    // The replacement uses the same prefix while the first Worker still owns the attempt.
    await scenario.restartWorker();
    const draining = mode === 'drain' || mode === 'stuck-upload';
    if (draining) {
      child.kill('SIGTERM');
      // Outlive the short test lease. Graceful shutdown must keep renewing it.
      await new Promise(resolve => setTimeout(resolve, 1800));
      await scenario.scheduler.recover();
      expect(await scenario.state()).toBe('running');
      if (mode === 'drain') release();
      expect(await exited).toEqual({ code: 0, signal: null });
      if (mode === 'stuck-upload') {
        release();
        await scenario.makeDue();
        await scenario.dispatchDue();
      }
    } else {
      child.kill('SIGKILL');
      expect((await exited).signal).toBe('SIGKILL');
      release();
      await vi.waitFor(async () => {
        await scenario.scheduler.recover();
        expect(await scenario.state()).toBe('reconciling');
      }, { timeout: 5000, interval: 100 });
      await scenario.dispatchDue();
    }
    if (mode !== 'saved-callback') {
      await vi.waitFor(async () => {
        expect(provider.calls.receipts).toContain(original.taskId);
        expect((await root.query('SELECT remote_task_id FROM funasr_jobs WHERE task_id=$1', [scenario.taskId])).rows[0].remote_task_id)
          .toBe(original.taskId);
      }, { timeout: 5000 });
      expect(await provider.deliver(original)).toBe(204);
    }
    await scenario.finish();
    expect(provider.calls.submissions.map(call => call.key)).toEqual(
      mode === 'lost-202' || mode === 'stuck-upload' ? [original.key, original.key] : [original.key]);
    expect(provider.accepted).toHaveLength(1);
    expect(provider.calls.results).toHaveLength(0);
    const attempts = await root.query('SELECT owner,state FROM task_attempts WHERE task_id=$1 ORDER BY attempt_no', [scenario.taskId]);
    expect(attempts.rows[0].state).toBe(draining ? 'waiting_external' : 'abandoned');
    expect(attempts.rows.at(-1).owner).not.toBe(attempts.rows[0].owner);
    const next = await scenario.enqueue();
    await scenario.dispatchDue(next.taskId);
    await vi.waitFor(() => expect(provider.accepted).toHaveLength(2), { timeout: 5000 });
    expect(await provider.deliver(provider.accepted[1]!)).toBe(204);
    await scenario.finish(next);
  }, 30_000);
});

it('T09 resumes an external result after a process loss before local persistence and charges once', async () => {
  const provider = await fakeCpuFunAsr(fakeAckNodePool(1),'cuda:0');
  const scenario = await startWorkflow(provider,undefined,{taskCredits:1});
  const { child, exited } = await scenario.runWorkerProcess(10000);
  const persisted = async () => (await root.query(`SELECT t.state,t.external_state,t.reservation_id,t.error_code,j.submission_id,j.remote_task_id,j.event_id
    FROM tasks t JOIN funasr_jobs j ON j.task_id=t.id WHERE t.id=$1`,[scenario.taskId])).rows[0]!;
  await vi.waitFor(async()=>{
    await scenario.dispatchIfDue();
    provider.verify();
    const row=await persisted();
    expect(provider.accepted,JSON.stringify({state:row.state,error:row.error_code,requests:provider.calls.submissions.length})).toHaveLength(1);
    expect(row).toMatchObject({state:'waiting_external',external_state:'submitted',remote_task_id:provider.accepted[0]!.taskId,event_id:null});
  },{timeout:8000});
  const original=provider.accepted[0]!,before=await persisted();
  await scenario.makeDue();
  await vi.waitFor(async()=>{
    await scenario.dispatchIfDue();
    expect(provider.calls.results).toContainEqual({taskId:original.taskId,status:409});
    expect(await persisted()).toMatchObject({state:'waiting_external',submission_id:before.submission_id,remote_task_id:original.taskId,event_id:null});
  },{timeout:6000});
  expect(provider.calls.submissions).toHaveLength(1);

  let unblock!:()=>void;
  provider.controls.resultBarrier=new Promise<void>(resolve=>{unblock=resolve;});
  try{
    provider.controls.resultAvailable=true;
    await scenario.makeDue();
    await vi.waitFor(async()=>{
      await scenario.dispatchIfDue();
      expect(provider.calls.results).toContainEqual({taskId:original.taskId,status:200});
    },{timeout:6000});
    expect(await persisted()).toMatchObject({state:'running',event_id:null});
    expect((await root.query('SELECT 1 FROM task_results WHERE task_id=$1',[scenario.taskId])).rowCount).toBe(0);
    child.kill('SIGKILL');
    expect((await exited).signal).toBe('SIGKILL');
  }finally{unblock();}

  await scenario.restartWorker();
  await vi.waitFor(async()=>{
    await scenario.scheduler.recover();
    expect(await scenario.state()).toBe('reconciling');
  },{timeout:5500});
  await scenario.makeDue();
  await scenario.finish();
  const after=await persisted();
  expect(after).toMatchObject({state:'succeeded',submission_id:before.submission_id,remote_task_id:original.taskId,event_id:original.eventId});
  expect(provider.accepted).toHaveLength(1);
  expect(provider.calls.submissions).toHaveLength(1);
  expect(provider.calls.acknowledgments).toEqual([original.eventId]);
  const charges=(await root.query(`SELECT b.status,count(l.entry_id)::int AS n,sum(l.credits)::text credits
    FROM credit_reservations b JOIN credit_ledger_entries l USING(reservation_id)
    WHERE b.reservation_id=$1 AND l.entry_type='commit' GROUP BY b.status`,[after.reservation_id])).rows;
  expect(charges).toEqual([{status:'committed',n:1,credits:'1'}]);
  console.log(JSON.stringify({test:'T09',task:scenario.taskId,request:after.submission_id,remote:after.remote_task_id,
    accepted:provider.accepted.length,polls:provider.calls.results.map(result=>result.status),charges}));
},30000);

it('releases the credit reservation when the original object is missing before submission', async () => {
  const provider = await fakeCpuFunAsr(fakeAckNodePool(1), 'cuda:0');
  const scenario = await startWorkflow(provider, undefined, { taskCredits: 1 });
  await root.query("UPDATE content_assets SET source_kind='recorder_card',source_id=$2 WHERE content_asset_id=$1",
    [scenario.contentAssetId, randomUUID()]);
  await root.query('UPDATE resources SET object_key=$2 WHERE resource_id=$1', [scenario.resourceId, randomUUID()]);
  await scenario.dispatchDue();
  await vi.waitFor(async () => {
    const { rows } = await root.query(`SELECT t.state,t.external_state,t.error_code,b.status AS credit_status
      FROM tasks t JOIN credit_reservations b ON b.reservation_id=t.reservation_id WHERE t.id=$1`, [scenario.taskId]);
    expect(rows).toEqual([{state:'failed',external_state:'none',error_code:'FUNASR_ORIGINAL_AUDIO_UNAVAILABLE',credit_status:'released'}]);
  }, { timeout: 5000 });
  expect(provider.calls.submissions).toHaveLength(0);
  const detail = await scenario.api.inject({ method: 'GET', url: scenario.assetPath, headers: scenario.headers });
  expect(detail.statusCode, detail.body).toBe(200);
  expect(detail.json().data).toMatchObject({
    contentStatus:'failed',resourceRefs:[{resourceId:scenario.resourceId,usage:'original'}],
    processing:{stage:'failed',failedStage:'transcription',errorCode:'FUNASR_ORIGINAL_AUDIO_UNAVAILABLE',allowedActions:[]},
  });
  const retry = await scenario.api.inject({ method:'POST',url:scenario.assetPath+'/processing-runs',
    headers:{...scenario.headers,'idempotency-key':randomUUID()},payload:{action:'retry'} });
  expect(retry.statusCode,retry.body).toBe(409);
});

it('keeps a transient audio read failure retryable before the first POST', async () => {
  const provider = await fakeFunAsr(false, false);
  const scenario = await startWorkflow(provider);
  const read = vi.spyOn(storagePorts.LocalStorageAdapter.prototype, 'read');
  cleanup.push(async () => { read.mockRestore(); });
  read.mockRejectedValueOnce(Object.assign(new Error('storage timeout'), { code: 'ETIMEDOUT' }));

  await scenario.dispatchDue();
  await vi.waitFor(async () => {
    const { rows } = await root.query('SELECT state,external_state FROM tasks WHERE id=$1', [scenario.taskId]);
    expect(rows).toEqual([{ state:'waiting_external',external_state:'none' }]);
  }, { timeout: 5000 });
  expect(read).toHaveBeenCalledTimes(1);
  await scenario.makeDue();
  await scenario.finish();
  expect(read).toHaveBeenCalledTimes(2);
});

describe('video upload to transcript', () => {
  it('claims the uploaded video, registers the generated WAV once, and saves the provider result', async () => {
    // On a Linux development host the fixture runner can call the production extractor.
    // CI uses a conversion double, keeping the SQL, Redis, queue and provider protocol real.
    const fixture = process.env.TEST_VIDEO_NATIVE_FIXTURE;
    const video = fixture ? await readFile(join(fixture, 'input.mp4')) : Buffer.from('video-test-input');
    const wav = fixture ? await readFile(join(fixture, 'output.wav')) : Buffer.alloc(76, 0x55);
    const converter = vi.spyOn(nativeAudio, 'extractLocalAudio').mockImplementation(async (source, destination) => {
      expect(await readFile(source)).toEqual(video);
      if (fixture) await promisify(execFile)(join(fixture, 'convert'), [source, destination], { timeout: 20000 });
      else await writeFile(destination, wav, { flag: 'wx' });
    });
    cleanup.push(async () => { converter.mockRestore(); });
    const provider = await fakeFunAsr(false, false, wav);
    const agent = await listenFunAsr(async (req,res) => {
      expect(req.url).toBe('/internal/v1/ai-template-runs');
      expect(JSON.parse((await raw(req)).toString('utf8'))).toMatchObject({text:provider.originalText,stream:false});
      return json(res,200,{text:'视频讨论纪要'});
    });
    const scenario = await startWorkflow(provider, undefined, { video, assetIndexing: true, agentOrigin:agent.base });
    expect(await mediaTitleTasks(scenario.userId)).toEqual([]);
    await vi.waitFor(async () => {
      provider.verify();
      await scenario.dispatchIfDue();
      expect(await scenario.state()).toBe('succeeded');
    }, { timeout: 10000 });
    expect(converter).toHaveBeenCalledTimes(1);
    expect(provider.calls.submitted).toBe(1);
    const response = await scenario.api.inject({ method: 'GET', url: scenario.assetPath + '/transcription/text', headers: scenario.headers });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().data.text).toBe(provider.originalText);
    const detail = await scenario.api.inject({ url: scenario.assetPath, headers: scenario.headers });
    expect(detail.statusCode).toBe(200);
    expect(await transcriptIndexIntents(scenario.userId)).toEqual([
      { source_revision: detail.json().data.rawPartRevisionId, state: 'queued', intent_status: 'pending' },
    ]);
    expect(detail.json().data).toMatchObject({ contentStatus: 'ready', content: { resources: [{ usage: 'original', mimeType: 'audio/wav' }] } });
    expect(detail.json().data.resourceRefs.map((ref: { usage: string }) => ref.usage).sort()).toEqual(['original', 'source-video']);
    const titles = await mediaTitleTasks(scenario.userId);
    expect(titles).toHaveLength(1);
    const titleId = titles[0]!.id;
    await scenario.dispatchDue(titleId);
    await vi.waitFor(async () => {
      agent.verify();
      expect(await scenario.state(titleId)).toBe('succeeded');
    },{timeout:6000});
    const named = await scenario.api.inject({ url: scenario.assetPath, headers: scenario.headers });
    expect(named.json().data).toMatchObject({title:'视频讨论纪要',rawPartRevisionId:detail.json().data.rawPartRevisionId});
    const rename = await scenario.api.inject({ method: 'PATCH', url: scenario.assetPath + '/transcription/speaker-name',
      headers: { ...scenario.headers, 'if-match': named.json().data.etag, 'x-idempotency-key': randomUUID() },
      payload: { scope: 'segment', segmentId: detail.json().data.content.transcription.segments[0].segmentId, speakerName: '视频嘉宾' } });
    expect(rename.statusCode, rename.body).toBe(200);
    const refreshed = await scenario.api.inject({ method: 'GET', url: scenario.assetPath, headers: scenario.headers });
    expect(refreshed.json().data).toMatchObject({ etag: rename.json().data.etag,
      content: { transcription: { segments: [
        { speakerId: 'speaker_0', speakerNumber: 1, speakerName: '视频嘉宾' },
        { speakerId: 'speaker_1', speakerNumber: 2, speakerName: null },
      ] } },
    });
    await vi.waitFor(() => expect(provider.calls.acked).toHaveLength(1));
  }, 30000);
});

function expectTianlaiUrl(request: {SourceType?: number; Url?: string; Data?: string; DataLen?: number}, key: string) {
  expect(request.SourceType).toBe(0);
  expect(request.Data).toBeUndefined();
  expect(request.DataLen).toBeUndefined();
  const url = new URL(request.Url!);
  expect(url.origin).toBe('https://fixture-assets.oss-cn-beijing.aliyuncs.com');
  expect(url.pathname).toBe('/uploads/' + key);
  expect(url.searchParams.get('x-oss-expires')).toBe('900');
  expect(url.searchParams.has('x-oss-signature')).toBe(true);
  return url;
}

function mockTianlaiOverflow(base: string) {
  const start = vi.fn(async () => {});
  const gpu: FunAsrCompute = {
    start,
    async status() { return { state: 'ready', baseUrl: base, slots: 1, bestEffort: true }; },
    async release() { return 'released'; },
  };
  const submit = vi.spyOn(asr.v20190614.Client.prototype, 'CreateRecTask').mockResolvedValue({ Data: { TaskId: 42 }, RequestId: 'test' });
  const poll = vi.spyOn(asr.v20190614.Client.prototype, 'DescribeTaskStatus');
  cleanup.push(async () => { submit.mockRestore(); poll.mockRestore(); });
  poll.mockResolvedValue({ Data: { Status: 2, AudioDuration: 1, Result: '花火。',
    ResultDetail: [{ FinalSentence: '花火。', StartMs: 0, EndMs: 1000, SpeakerId: 0 }] }, RequestId: 'test' });
  return { start, submit, poll, options: { gpuCompute: gpu, gpuCallbacks: true, maxComputePods: 1, tianlai: true } };
}

describe('chat media attachment transcription', () => {
  it.each(['audio', 'video', 'video-without-audio', 'audio-tianlai', 'video-tianlai'] as const)(
    'prepares %s in chat and settles its reservation once', async format => {
    const isVideo = format.startsWith('video');
    const noAudio = format === 'video-without-audio';
    const native = isVideo && !noAudio ? process.env.TEST_VIDEO_NATIVE_FIXTURE : undefined;
    const video = native ? await readFile(join(native,'input.mp4')) : Buffer.from('chat-video-fixture');
    const wav = native ? await readFile(join(native,'output.wav')) : isVideo ? Buffer.alloc(80, 0x55) : audio;
    const converter = vi.spyOn(nativeAudio,'extractLocalAudio').mockImplementation(async (source,destination) => {
      expect(await readFile(source)).toEqual(video);
      if (noAudio) throw new Error('AUDIO_EXTRACTION_FAILED');
      if (native) await promisify(execFile)(join(native,'convert'),[source,destination],{timeout:20_000});
      else await writeFile(destination,wav,{flag:'wx'});
    });
    cleanup.push(async () => { converter.mockRestore(); });
    const provider = await fakeFunAsr(true,false,wav);
    const tianlai = format.endsWith('-tianlai') ? mockTianlaiOverflow(provider.base) : undefined;
    const scenario = await setupWorkflow(provider,undefined,{video,taskCredits:1,...tianlai?.options});
    const userId = await insertFixtureUser(root);
    const headers = fixtureScopeHeaders(await insertFixtureSession(root,userId));
    const post = (url: string,payload: object) => scenario.api.inject({
      method:'POST',url,headers:{...headers,'idempotency-key':randomUUID()},payload,
    });
    const payload = isVideo ? video : wav;
    const token = await post('/api/v1/media/upload-token',{
      fileName:isVideo?'sample.mp4':'voice.wav',mimeType:isVideo?'video/mp4':'audio/wav',sizeBytes:payload.length,
    });
    expect(token.statusCode,token.body).toBe(200);
    const upload=token.json().data;
    await scenario.oss!.uploadPart(upload.uploadUrl,payload,upload.headers);
    const complete=await post(`/api/v1/media/uploads/${upload.uploadId}/complete`,{});
    expect(complete.statusCode,complete.body).toBe(200);
    const {resourceId}=complete.json().data.resource;
    const prepare={threadId:randomUUID(),messageId:randomUUID(),resourceId};
    const url='/internal/v1/chat/attachments';
    const start=await post(url+'/prepare',prepare);
    expect(start.statusCode,start.body).toBe(202);
    const {taskId}=start.json().data;
    expect((await post(url+'/prepare',prepare)).json().data.taskId).toBe(taskId);
    const status = await post(url+'/prepare',{...prepare,statusOnly:true});
    expect(status.statusCode,status.body).toBe(202);
    expect(status.json().data).toMatchObject({state:'processing',taskId});
    await vi.waitFor(async()=>{
      provider.verify();
      await scenario.dispatchIfDue(taskId);
      expect(await scenario.state(taskId)).toBe(noAudio?'failed':'succeeded');
    },{timeout:10_000});
    expect((await root.query('SELECT 1 FROM asr_transcription_logs WHERE task_id=$1',[taskId])).rowCount).toBe(0);
    if (noAudio) {
      const failed = await post(url+'/prepare',{...prepare,statusOnly:true});
      expect(failed.json().data).toMatchObject({state:'failed',errorCode:'AUDIO_EXTRACTION_FAILED'});
      expect(provider.calls.submitted).toBe(0);
      expect((await root.query(`SELECT r.status FROM tasks t JOIN credit_reservations r USING(reservation_id)
        WHERE t.id=$1`,[taskId])).rows).toEqual([{status:'released'}]);
      return;
    }
    if (tianlai) {
      expect(tianlai.submit).toHaveBeenCalledOnce();
      expectTianlaiUrl(tianlai.submit.mock.calls[0]![0], isVideo ? taskId : resourceId);
      expect(tianlai.start).not.toHaveBeenCalled();
      expect(provider.calls.submitted).toBe(0);
    } else {
      expect(await provider.deliver()).toBe(204);
      expect(provider.calls.submitted).toBe(1);
    }
    expect(converter).toHaveBeenCalledTimes(isVideo?1:0);
    const committed=await post(url+'/refs',{action:'commit',threadId:prepare.threadId,messageId:prepare.messageId,attachments:[{resourceId}]});
    expect(committed.statusCode,committed.body).toBe(200);
    const result=await post(url+'/read',prepare);
    expect(result.statusCode,result.body).toBe(200);
    expect(result.json().data.text).toBe(tianlai ? '花火。' : provider.originalText);
    expect((await root.query('SELECT 1 FROM content_assets WHERE user_id=$1',[userId])).rowCount).toBe(0);
    expect((await root.query(`SELECT transcript,asset_applied FROM funasr_jobs WHERE task_id=$1`,[taskId])).rows)
      .toEqual([{transcript:null,asset_applied:false}]);
    const charges=await root.query(`SELECT count(*)::int AS commits FROM tasks t JOIN credit_ledger_entries l USING(reservation_id)
      WHERE t.id=$1 AND l.entry_type='commit'`,[taskId]);
    expect(charges.rows).toEqual([{commits:1}]);
    if (isVideo) await vi.waitFor(async()=>{
      expect((await root.query('SELECT chat_audio_identity FROM funasr_jobs WHERE task_id=$1',[taskId])).rows)
        .toEqual([{chat_audio_identity:null}]);
      await expect(scenario.oss!.head(taskId)).rejects.toMatchObject({code:'NoSuchKey'});
    },{timeout:9000});
  },30_000);
});

describe('Douyin share link to transcript', () => {
  it.each(['callback', 'tianlai', 'rejected', 'over-5mb', 'sign-failed'] as const)('imports a video once across Worker restart (%s)', async mode => {
    const useTianlai = mode === 'tianlai' || mode === 'over-5mb';
    const share = 'https://v.douyin.com/fixture/';
    const videoId = '7712345678901234567';
    const direct = 'https://fixture.example/video.mp4?signature=short-lived';
    const page = 'https://fixture.example/missing-media?signature=short-lived';
    const fetchHttp = globalThis.fetch;
    const providerHttp = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.href === share) return new Response(null, { status: 302, headers: { location: `https://www.douyin.com/video/${videoId}` } });
      if (url.origin === 'https://api.justoneapi.com') {
        expect(url.pathname).toBe('/api/douyin/get-video-detail/v2');
        expect(url.searchParams.get('videoId')).toBe(videoId);
        return Response.json({ code: 0, data: { aweme_detail: { aweme_id: videoId, aweme_type: 0, desc: '视频分享',
          video: { play_addr_h264: { url_list: [page] }, download_addr: { url_list: [direct] } } } } });
      }
      if (url.hostname !== '127.0.0.1') throw new Error('UNEXPECTED_FIXTURE_DESTINATION');
      return fetchHttp(input, init);
    });
    cleanup.push(async () => { providerHttp.mockRestore(); });
    const fixture = mode === 'callback' ? process.env.TEST_VIDEO_NATIVE_FIXTURE : undefined;
    const video = fixture ? await readFile(join(fixture, 'input.mp4')) : Buffer.from('link-video-fixture');
    const wav = fixture ? await readFile(join(fixture, 'output.wav'))
      : Buffer.alloc(mode === 'over-5mb' ? 5_000_001 : 32_044, 0x51);
    const download = vi.spyOn(mediaDownload, 'downloadVideo').mockImplementation(async (source, path) => {
      if (source === page) throw new Error('VIDEO_DOWNLOAD_NOT_MEDIA');
      expect(source).toBe(direct);
      await writeFile(path, video, { flag: 'wx' });
    });
    cleanup.push(async () => { download.mockRestore(); });
    const convert = vi.spyOn(nativeAudio, 'extractLocalAudio').mockImplementation(async (source, destination) => {
      expect(await readFile(source)).toEqual(video);
      if (fixture) await promisify(execFile)(join(fixture, 'convert'), [source, destination], { timeout: 20_000 });
      else await writeFile(destination, wav, { flag: 'wx' });
    });
    cleanup.push(async () => { convert.mockRestore(); });
    const provider = await fakeFunAsr(false, false, wav);
    const tianlai = mode === 'callback' ? undefined : mockTianlaiOverflow(provider.base);
    if (mode === 'rejected') {
      tianlai!.submit.mockRejectedValue(Object.assign(new Error('rejected'), { code: 'RequestLimitExceeded' }));
    }
    const env = await setupWorkflow(provider, undefined, { linkMedia: true, ...tianlai?.options });
    const sign = vi.spyOn(env.oss!, 'signUrl');
    if (mode === 'sign-failed') sign.mockRejectedValueOnce(new Error('signing failed'));
    const user = await insertFixtureUser(root), sessionId = randomUUID();
    const headers = fixtureScopeHeaders(await insertFixtureSession(root, user, sessionId));
    const key = randomUUID(), path = '/api/v1/link-extractions';
    const submit = (requestKey = key) => env.api.inject({ method: 'POST', url: path,
      headers: { ...headers, 'x-idempotency-key': requestKey }, payload: { sourceKind: 'home_upload', url: share, thoughts: '总结视频' } });
    // During the Worker rollout, old API pods still produce this exact header without ASR admission.
    const legacy = (await submit(randomUUID())).json().data.taskId;
    await root.query('UPDATE task_inputs SET body=$2 WHERE id=(SELECT input_id FROM tasks WHERE id=$1)',
      [legacy,JSON.stringify({sessionId,urlLength:share.length})+'\n'+share+'总结视频']);
    await env.dispatchDue(legacy);
    await vi.waitFor(async () => {
      const response = await env.api.inject({url:path+'/'+legacy,headers});
      expect(response.json().data).toMatchObject({state:'failed',error:{code:'LINK_ASR_UNAVAILABLE'}});
    }, {timeout:6000});
    expect((await root.query('SELECT 1 FROM funasr_jobs WHERE link_task_id=$1',[legacy])).rowCount).toBe(0);
    expect(download).not.toHaveBeenCalled();
    expect(provider.calls.submitted).toBe(0);

    const accepted = await submit();
    expect(accepted.statusCode, accepted.body).toBe(202);
    const { taskId } = accepted.json().data;
    const status = async () => (await env.api.inject({ url: path + '/' + taskId, headers })).json().data;
    const other = fixtureScopeHeaders(await insertFixtureSession(root, await insertFixtureUser(root)));
    expect((await env.api.inject({ url: path + '/' + taskId, headers: other })).statusCode).toBe(404);
    await env.dispatchDue(taskId);
    const child = await vi.waitFor(async () => {
      const result = await root.query('SELECT task_id FROM funasr_jobs WHERE link_task_id=$1', [taskId]);
      expect(result.rows, JSON.stringify(await status())).toHaveLength(1);
      return String(result.rows[0].task_id);
    }, { timeout: 12000 });
    expect(await status()).toEqual({ taskId, state: 'waiting_external' });
    expect((await root.query('SELECT 1 FROM content_assets WHERE user_id=$1', [user])).rows).toHaveLength(0);
    await vi.waitFor(async () => {
      await env.dispatchIfDue(child);
      provider.verify();
      if (useTianlai) expect(tianlai!.submit).toHaveBeenCalledOnce();
      else expect(provider.calls.submitted).toBe(1);
      expect(await env.state(child)).toBe('waiting_external');
    }, { timeout: 12000, interval: 25 });
    await env.restartWorker();
    if (!useTianlai) {
      expect(await provider.deliver()).toBe(204);
      expect(await provider.deliver()).toBe(204);
    }
    await vi.waitFor(async () => {
      await env.dispatchIfDue(child);
      await env.dispatchIfDue(taskId);
      expect(await status()).toMatchObject({ state: 'succeeded', taskId, result: { platform: 'douyin',
        title: '视频分享', contentType: 'video', markdown: useTianlai ? '花火。' : provider.originalText, outline: { taskId: expect.any(String) } } });
    }, { timeout: 10000 });
    expect((await submit()).json().data).toEqual({ taskId });
    expect((await root.query('SELECT source_kind FROM content_assets WHERE user_id=$1', [user])).rows).toEqual([{ source_kind: 'home_upload' }]);
    expect(download.mock.calls.map(call => call[0])).toEqual([page, direct]);
    const saved = await root.query('SELECT nodes FROM link_media_imports WHERE link_task_id=$1', [taskId]);
    expect(saved.rows[0].nodes).toEqual([{ kind: 'media', format: 'video', id: videoId }]);
    expect(convert).toHaveBeenCalledTimes(1);
    expect(provider.calls.submitted).toBe(useTianlai ? 0 : 1);
    expect(sign).toHaveBeenCalledTimes(tianlai ? 1 : 0);
    if (tianlai) {
      expect(tianlai.submit).toHaveBeenCalledTimes(mode === 'sign-failed' ? 0 : 1);
      if (mode !== 'sign-failed') {
        const { rows: [part] } = await root.query('SELECT resource_id,output_version FROM link_media_parts WHERE asr_task_id=$1', [child]);
        const url = expectTianlaiUrl(tianlai.submit.mock.calls[0]![0], part.resource_id);
        expect(url.searchParams.get('versionId')).toBe(part.output_version.slice('oss-version:'.length));
      }
      if (useTianlai) expect(tianlai.start).not.toHaveBeenCalled();
      const log = await root.query('SELECT compute_provider,tianlai_error_code,upload_attempts FROM asr_transcription_logs WHERE task_id=$1', [child]);
      expect(log.rows).toEqual([{ compute_provider: useTianlai ? 'tianlai' : 'acs',
        tianlai_error_code: useTianlai ? null : mode === 'sign-failed' ? 'TIANLAI_URL_UNAVAILABLE' : 'RequestLimitExceeded',
        upload_attempts: mode === 'rejected' ? 2 : 1 }]);
    }
  }, 40_000);
});

describe('Xiaoyuzhou share link to transcript', () => {
  it('saves the audio transcript and uses it to generate the link outline', async () => {
    const episodeId = '69f0d90f740bacea8777122d';
    const share = `https://www.xiaoyuzhoufm.com/episode/${episodeId}`;
    const audioUrl = 'https://media.xyzcdn.net/fixture/podcast.m4a';
    const title = '播客单集标题';
    const fetchHttp = globalThis.fetch;
    const pageRequest = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.hostname === '127.0.0.1') return fetchHttp(input, init);
      expect(url.href).toBe(share);
      const page = { props: { pageProps: { statusCode: 200, episode: {
        eid: episodeId, type: 'EPISODE', status: 'NORMAL', title, payType: 'FREE', isPrivateMedia: false,
        media: { mimeType: 'audio/mp4', source: { mode: 'PUBLIC', url: audioUrl } },
        shownotes: '节目说明', comments: ['页面评论'], video: { url: 'https://media.xyzcdn.net/fixture/video.mp4' },
      } } } };
      return new Response(`<script id="__NEXT_DATA__" type="application/json">${JSON.stringify(page)}</script>`);
    });
    cleanup.push(async () => { pageRequest.mockRestore(); });
    const sourceAudio = Buffer.from('podcast-audio-fixture');
    const wav = Buffer.alloc(76, 0x52);
    const download = vi.spyOn(mediaDownload, 'downloadVideo').mockImplementation(async (source, path) => {
      expect(source).toBe(audioUrl);
      await writeFile(path, sourceAudio, { flag: 'wx' });
    });
    cleanup.push(async () => { download.mockRestore(); });
    const convert = vi.spyOn(nativeAudio, 'extractLocalAudio').mockImplementation(async (source, destination) => {
      expect(await readFile(source)).toEqual(sourceAudio);
      await writeFile(destination, wav, { flag: 'wx' });
    });
    cleanup.push(async () => { convert.mockRestore(); });
    const asr = await fakeFunAsr(true, false, wav);
    const outlineInputs: unknown[] = [];
    const agent = await listenFunAsr(async (request, response) => {
      expect(request.url).toBe('/internal/v1/ai-template-runs');
      outlineInputs.push(JSON.parse((await raw(request)).toString('utf8')));
      return json(response, 200, { text: '播客纲要' });
    });
    const env = await setupWorkflow(asr, undefined, { linkMedia: true, agentOrigin: agent.base });
    const user = await insertFixtureUser(root);
    const headers = fixtureScopeHeaders(await insertFixtureSession(root, user));
    const path = '/api/v1/link-extractions';
    const accepted = await env.api.inject({ method: 'POST', url: path, headers: { ...headers, 'x-idempotency-key': randomUUID() },
      payload: { sourceKind: 'home_upload', url: share + '?share=ignored' } });
    expect(accepted.statusCode, accepted.body).toBe(202);
    const { taskId } = accepted.json().data;
    const status = async () => (await env.api.inject({ url: `${path}/${taskId}`, headers })).json().data;
    await env.dispatchDue(taskId);
    const childId = await vi.waitFor(async () => {
      const result = await root.query<{ task_id: string }>('SELECT task_id FROM funasr_jobs WHERE link_task_id=$1', [taskId]);
      expect(result.rows, JSON.stringify(await status())).toHaveLength(1);
      return result.rows[0]!.task_id;
    }, { timeout: 6000 });
    expect(await status()).toEqual({ taskId, state: 'waiting_external' });
    const { contentAssetId, outline } = await vi.waitFor(async () => {
      await env.dispatchIfDue(childId);
      await env.dispatchIfDue(taskId);
      asr.verify();
      const result = await status();
      expect(result).toMatchObject({ state: 'succeeded', result: { platform: 'xiaoyuzhou', title, contentType: 'audio',
        markdown: asr.originalText, outline: { taskId: expect.any(String) } } });
      return result.result;
    }, { timeout: 10_000 });
    const detail = await env.api.inject({ url: `/api/v1/content-assets/${contentAssetId}`, headers });
    expect(detail.json().data).toMatchObject({ assetKind: 'link', content: {text: asr.originalText} });
    const readOutline = async () => (await env.api.inject({
      url: `/api/v1/content-assets/${contentAssetId}/parts/outline`, headers,
    })).json().data;
    expect(await readOutline()).toMatchObject({ status: 'processing', taskId: outline.taskId });
    await vi.waitFor(async () => {
      await env.dispatchIfDue(outline.taskId);
      agent.verify();
      expect(await status()).toMatchObject({ result: { outline: { state: 'succeeded', markdown: '播客纲要' } } });
    }, { timeout: 6000 });
    expect(await readOutline()).toMatchObject({ status: 'ready', contentMarkdown:'播客纲要', taskId: outline.taskId });
    expect(outlineInputs).toEqual([expect.objectContaining({ text: '标题：'+title+'\n\n'+asr.originalText, stream: false })]);
    expect(download).toHaveBeenCalledTimes(1);
    expect(asr.calls.submitted).toBe(1);
  }, 30_000);
});

describe('callback-first FunASR with isolated PostgreSQL, Redis and a loopback provider', () => {
  it.each(['callback','poll'])('indexes the first transcript once via %s and replaces it after an edit', async delivery => {
    const index = mockKnowledgeIndex();
    const target = vi.spyOn(kbProfile, 'knowledgeIndex').mockReturnValue(index);
    cleanup.push(async () => target.mockRestore());
    const scenario = await startWorkflow(await fakeFunAsr(delivery === 'callback', false), undefined, {assetIndexing:true});
    const {api, headers, assetPath, contentAssetId, taskId, userId} = scenario;
    const builds = async () => {
      const reply = await api.inject({url: assetPath + '/ingestions', headers});
      expect(reply.statusCode, reply.body).toBe(200);
      return reply.json().data.items as {sourceRevision:string; jobId:string; status:string}[];
    };
    const publish = async (revision:string, text:string) => {
      const matching = (await builds()).filter(b => b.sourceRevision === revision);
      expect(matching).toHaveLength(1);
      const jobId = matching[0]!.jobId;
      await scenario.dispatchDue(jobId);
      await vi.waitFor(async () => expect(await scenario.state(jobId)).toBe('succeeded'), {timeout:5000});
      expect((await builds()).find(b => b.jobId === jobId)?.status).toBe('ready');
      // The corrected transcript has paragraph breaks and may span multiple points.
      const {rows} = await root.query<{point_id:string}>(`SELECT c.point_id
        FROM kb_content_asset_hybrid_chunks c JOIN kb_content_asset_hybrid_builds b ON b.id=c.build_id
        WHERE b.task_id=$1 AND b.published ORDER BY c.ordinal`, [jobId]);
      expect(index.points.size).toBe(rows.length);
      const points = rows.map(row => index.points.get(row.point_id));
      for (const point of points) expect(point).toMatchObject({
        userId, sourceId:contentAssetId, sourceType:'content_asset',
        assetMetadata:{assetKind:'audio'}, embedding:expect.any(Array),
      });
      expect(points.map(point => point!.content).join('')).toBe(text);
    };
    expect(await builds()).toEqual([]);
    const revision = await scenario.finish();
    if (delivery === 'callback') expect(await scenario.funasr.deliver()).toBe(204);
    else expect(scenario.funasr.calls.resultRequests).toHaveLength(1);
    await publish(revision, scenario.funasr.originalText);
    const edit = await api.inject({method:'PATCH',url:`${assetPath}/transcription/segments/${taskId}:0`,
      headers:{...headers,'x-idempotency-key':randomUUID()},payload:{text:'校对后。',revision:0}});
    expect(edit.statusCode, edit.body).toBe(200);
    await publish(edit.json().data.rawPartRevisionId, '校对后。\n\n' + secondSegment);
    expect(await builds()).toHaveLength(2);
  }, 20_000);

  it('persists a VAD-timed segment with missing CTC timestamps and returns it in asset detail', async () => {
    const provider = await fakeFunAsr(true, false, audio, [
      { start_ms: 0, end_ms: 2000, speaker_id: 'speaker_0', text: firstSegment, timestamps_ms: [[0, 2000]] },
      { start_ms: 2100, end_ms: 4523, speaker_id: null, text: secondSegment, timestamps_ms: [] },
    ]);
    const scenario = await startWorkflow(provider);
    await scenario.finish();
    expect(provider.calls.callback).toBe(204);

    const detail = await scenario.api.inject({ url: scenario.assetPath, headers: scenario.headers });
    expect(detail.statusCode).toBe(200);
    expect(detail.json().data.content).toMatchObject({ text: provider.originalText, transcription: { segments: [
      { startMs: 0, endMs: 2000, speakerId: 'speaker_0', text: firstSegment },
      { startMs: 2100, endMs: 4523, speakerId: null, text: secondSegment },
    ] } });
    const fullText = await scenario.api.inject({ url: `${scenario.assetPath}/transcription/text`, headers: scenario.headers });
    expect(fullText.statusCode).toBe(200);
    expect(fullText.json().data.text).toBe(provider.originalText);
    expect(await transcriptIndexIntents(scenario.userId)).toEqual([]);
  }, 20_000);

  it('queues one recorder outline for the newly transcribed raw revision when the callback is replayed', async () => {
    const calls: {headers:IncomingMessage['headers'];body:unknown}[]=[];
    const agent = await listenFunAsr(async (req,res) => {
      expect(req.url).toBe('/internal/v1/ai-template-runs');
      calls.push({headers:req.headers,body:JSON.parse((await raw(req)).toString('utf8'))});
      return json(res,200,{text:'录音纲要'});
    });
    const scenario = await startWorkflow(await fakeFunAsr(true,false),undefined,{agentOrigin:agent.base,assetIndexing:true});
    // Seed the post-archive source before dispatch; this fixture uses local storage
    // so it can run the real ASR worker without a recording card or a cloud bucket.
    const sourceId = [randomUUID(),'sample.wav'].map(value => Buffer.from(value).toString('base64url')).join('.');
    const {rows: [asset]} = await root.query<{user_id: string}>(`UPDATE content_assets
      SET source_kind='recorder_card',source_id=$2 WHERE content_asset_id=$1 RETURNING user_id`, [scenario.contentAssetId,sourceId]);
    const {rows: [before]} = await root.query<{part_revision_id: string}>(
      "SELECT part_revision_id FROM content_asset_parts WHERE content_asset_id=$1 AND part='raw'",[scenario.contentAssetId]);
    const outlines = async () => (await root.query<{id: string; external_reference: string; intents: number}>(`
      SELECT t.id,t.external_reference,count(o.id)::int AS intents FROM tasks t
      LEFT JOIN task_outbox o ON o.task_id=t.id WHERE t.kind='content-asset.recording-outline' AND t.user_id=$1
      GROUP BY t.id`, [asset!.user_id])).rows;

    expect(await outlines()).toEqual([]);
    const writtenRevision = await scenario.finish();
    expect(scenario.funasr.calls.callback).toBe(204);
    expect(writtenRevision).not.toBe(before!.part_revision_id);
    const queued = await outlines();
    expect(queued).toEqual([{id:expect.any(String),external_reference:`recording-outline:${scenario.contentAssetId}:${writtenRevision}`,intents:1}]);
    expect(await transcriptIndexIntents(scenario.userId)).toEqual([
      { source_revision: writtenRevision, state: 'queued', intent_status: 'pending' },
    ]);
    expect(await scenario.funasr.deliver()).toBe(204);
    expect(await outlines()).toEqual(queued);
    const outlineId = queued[0]!.id;
    await scenario.dispatchIfDue(outlineId);
    await vi.waitFor(async () => {
      agent.verify();
      expect(await scenario.state(outlineId)).toBe('succeeded');
    },{timeout:6000});
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers).toMatchObject({'x-huahuo-user-id':asset!.user_id,
      'x-huahuo-session-id':scenario.headers['x-huahuo-session-id'],'x-huahuo-auth-method':'bearer','x-idempotency-key':outlineId});
    expect(calls[0]!.headers.authorization).toBeUndefined();
    expect(calls[0]!.body).toMatchObject({stream:false,text:'标题：测试录音\n\n'+scenario.funasr.originalText});
    const detail=await scenario.api.inject({url:scenario.assetPath,headers:scenario.headers});
    expect(detail.json().data.processing).toMatchObject({stage:'completed',outlineRunId:outlineId});
    const segment=detail.json().data.content.transcription.segments[0];
    const corrected=await scenario.api.inject({method:'PATCH',url:scenario.assetPath+'/transcription/segments/'+segment.segmentId,
      headers:{...scenario.headers,'x-idempotency-key':randomUUID()},payload:{text:'修正会议金额',revision:segment.revision}});
    expect(corrected.statusCode,corrected.body).toBe(200);
    const after=await scenario.api.inject({url:scenario.assetPath,headers:scenario.headers});
    expect(after.json().data.processing).toMatchObject({stage:'completed',allowedActions:[]});
    expect((await scenario.api.inject({url:scenario.assetPath+'/parts/outline',headers:scenario.headers})).json().data)
      .toMatchObject({status:'ready',contentMarkdown:'录音纲要'});
    expect(await outlines()).toHaveLength(1);
  }, 20_000);

  it('stores an authenticated callback delivered before 202, rejects a bad signature and applies duplicates once', async () => {
    const scenario = await startWorkflow(await fakeFunAsr(true, false), undefined, { assetIndexing: true });
    const revision = await scenario.finish();
    const { calls } = scenario.funasr;
    expect(calls.invalidCallback).toBe(401);
    expect(calls.callback).toBeGreaterThanOrEqual(200);
    expect(calls.callback).toBeLessThan(300);
    expect(calls.callbackAt).toBeLessThanOrEqual(calls.acceptanceAt);
    expect(calls.submitted).toBe(1);
    expect(calls.resultRequests).toEqual([]);
    expect(calls.acked).toEqual([]);
    const duplicate = await scenario.funasr.deliver();
    expect(duplicate).toBeGreaterThanOrEqual(200);
    expect(duplicate).toBeLessThan(300);
    expect(await scenario.finish()).toBe(revision);
    expect(await transcriptIndexIntents(scenario.userId)).toEqual([
      { source_revision: revision, state: 'queued', intent_status: 'pending' },
    ]);
    const logged = await root.query(`SELECT user_id,resource_id,state,processing_ms,delivery,upload_attempts
      FROM asr_transcription_logs WHERE task_id=$1`,[scenario.taskId]);
    expect(logged.rows).toEqual([{user_id:scenario.userId,resource_id:scenario.resourceId,state:'succeeded',
      processing_ms:'830',delivery:'callback',upload_attempts:1}]);
    await scenario.waitForIdleRelease();
  }, 20_000);

  it.each([
    ['success', null], ['failed', 'TIANLAI_TASK_FAILED'], ['uncertain', 'TIANLAI_SUBMIT_FAILED'],
    ['limited', 'RequestLimitExceeded'], ['timeout', 'TIANLAI_TIMEOUT'], ['invalid', 'TIANLAI_INVALID_STATUS'],
    ['denied', 'AuthFailure.UnauthorizedOperation'],
  ])('routes assets to Tianlai and settles once (%s)', async (mode, expectedCode) => {
    const provider = await fakeCpuFunAsr(fakeAckNodePool(1), 'cuda:0');
    const { start, submit, poll, options } = mockTianlaiOverflow(provider.base);
    if (mode === 'uncertain') submit.mockRejectedValue(new Error('unknown response'));
    if (mode === 'limited') submit.mockRejectedValue(Object.assign(new Error('private request data'), { code: 'RequestLimitExceeded' }));
    poll.mockResolvedValueOnce({ Data: { Status: 1 }, RequestId: 'test' }).mockResolvedValue({
      Data: mode === 'failed' ? { Status: 3 } : { Status: 2, AudioDuration: 15,
        Result: '说话人编号和时间戳', ResultDetail: [
          { FinalSentence: '花火。', StartMs: 0, EndMs: 5300, SpeakerId: 0 },
          { FinalSentence: '收到。', StartMs: 5000, EndMs: 11000, SpeakerId: 1 },
        ] }, RequestId: 'test',
    });
    const scenario = await startWorkflow(provider, undefined, options);
    // Ordinary uploads may not have a duration. Their source bytes are still available.
    await vi.waitFor(async () => {
      await scenario.dispatchIfDue();
      expect(submit).toHaveBeenCalledOnce();
    }, { timeout: 12_000 });
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ EngineModelType: '16k_zh_en_meeting',
      SpeakerDiarization: 1, HotwordList: '花火|5' }));
    const { rows: [resource] } = await root.query('SELECT object_key FROM resources WHERE resource_id=$1', [scenario.resourceId]);
    expectTianlaiUrl(submit.mock.calls[0]![0], resource.object_key);
    if (mode !== 'uncertain' && mode !== 'limited') {
      await scenario.restartWorker();
      await vi.waitFor(async () => {
        await scenario.dispatchIfDue();
        expect(poll).toHaveBeenCalledWith({ TaskId: 42 });
      }, { timeout: 10_000 });
      await scenario.makeDue();
      if (mode === 'invalid') poll.mockResolvedValue({ Data: {}, RequestId: 'test' });
      if (mode === 'denied') poll.mockRejectedValue(Object.assign(new Error('private request data'), { code: expectedCode }));
      if (mode === 'timeout') poll.mockImplementation(async () => {
        await root.query("UPDATE funasr_jobs SET deadline_at=now()-interval '1 second' WHERE task_id=$1", [scenario.taskId]);
        return { Data: { Status: 1 }, RequestId: 'test' };
      });
    }
    if (mode === 'success') {
      await vi.waitFor(async () => {
        await scenario.dispatchIfDue();
        expect(await scenario.state()).toBe('succeeded');
      }, { timeout: 10_000 });
      expect(start).not.toHaveBeenCalled();
      const detail = await scenario.api.inject({ url: scenario.assetPath, headers: scenario.headers });
      expect(detail.json().data.content.transcription.segments).toMatchObject([
        { speakerNumber: 1, startMs: 0, endMs: 5300, text: '花火。' },
        { speakerNumber: 2, startMs: 5000, endMs: 11000, text: '收到。' },
      ]);
      expect((await root.query('SELECT compute_provider,delivery FROM asr_transcription_logs WHERE task_id=$1',
        [scenario.taskId])).rows).toEqual([{ compute_provider: 'tianlai', delivery: 'poll' }]);
    } else {
      await vi.waitFor(async () => {
        await scenario.dispatchIfDue();
        expect(provider.accepted).toHaveLength(1);
      }, { timeout: 12_000 });
      expect(await provider.deliver(provider.accepted[0]!)).toBe(204);
      await scenario.finish();
    }
    expect(submit).toHaveBeenCalledOnce();
    expect((await root.query('SELECT state,error_code,tianlai_error_code FROM asr_transcription_logs WHERE task_id=$1',
      [scenario.taskId])).rows).toEqual([{ state: 'succeeded', error_code: null, tianlai_error_code: expectedCode }]);
    expect((await root.query('SELECT id FROM task_results WHERE task_id=$1', [scenario.taskId])).rows).toHaveLength(1);
  }, 45_000);

  it('filters the read-only ASR logs and counts deliveries on a reused Pod', async () => {
    const provider = await fakeCpuFunAsr(fakeAckNodePool(1),'cuda:0');
    provider.controls.failTranscription = true;
    const now = Date.now();
    const startup = {podName:'fixture-asr-'+randomUUID(),startedAt:new Date(now-30_000),
      containerStartedAt:new Date(now-10_000),readyAt:new Date(now)};
    const gpu: FunAsrCompute = {
      async start() {},
      async status() { return {state:'ready',baseUrl:provider.base,slots:1,bestEffort:true,startup}; },
      async release() { return 'released'; },
    };
    const scenario = await startWorkflow(provider,undefined,{gpuCompute:gpu,gpuCallbacks:true,maxComputePods:1,idleMs:180_000});
    await vi.waitFor(async () => {
      await scenario.dispatchIfDue();
      expect(provider.accepted).toHaveLength(1);
      expect((await root.query('SELECT gpu_accepted_at FROM funasr_jobs WHERE task_id=$1',[scenario.taskId])).rows[0]
        .gpu_accepted_at).toBeInstanceOf(Date);
    },{timeout:12_000});
    expect(await provider.deliver(provider.accepted[0]!)).toBe(204);
    await vi.waitFor(async () => {
      await scenario.dispatchIfDue();
      expect(await scenario.state()).toBe('failed');
    });

    provider.controls.failTranscription = false;
    const second = await scenario.enqueue();
    await vi.waitFor(async () => {
      await scenario.dispatchIfDue(second.taskId);
      expect(provider.accepted).toHaveLength(2);
    },{timeout:12_000});
    expect(await provider.deliver(provider.accepted[1]!)).toBe(204);
    await scenario.finish(second);

    const config = loadTestConfig('admin',{
      ...testJwtEnv,DATABASE_URL:database!.url('ADMIN'),ADMIN_SESSION_SECRET:'a'.repeat(40),
      ADMIN_PUBLIC_BASE_URL:'http://127.0.0.1:3001',
      REDIS_CACHE_URL:process.env.REDIS_CACHE_URL,REDIS_QUEUE_URL:redis,
    });
    const admin = await buildAdminServer({config});
    const adminId = randomUUID();
    cleanup.push(async () => {
      await admin.close();
      await root.query(`WITH sessions AS (DELETE FROM admin_sessions WHERE admin_id=$1),
        audit AS (DELETE FROM admin_audit_events WHERE admin_id=$1)
        DELETE FROM admin_users WHERE id=$1`,[adminId]);
    });
    const username = 'asr-' + randomUUID(), password = 'isolated-asr-log-fixture-password';
    await root.query("INSERT INTO admin_users(id,username,password_hash,role) VALUES($1,$2,$3,'operator')",
      [adminId,username,await hashPassword(password)]);
    const login = await admin.inject({method:'POST',url:'/admin/api/v1/login',
      headers:{origin:config.adminOrigin},payload:{username,password},remoteAddress:'127.7.0.1'});
    expect(login.statusCode,login.body).toBe(200);
    const headers = {cookie:String(login.headers['set-cookie']).split(';')[0]!};
    const listPath = '/admin/api/v1/asr/transcription-logs';
    const resourceFilter = listPath+'?resourceId='+scenario.resourceId;
    expect((await admin.inject({url:resourceFilter})).statusCode).toBe(401);
    const failed = await admin.inject({url:resourceFilter+'&state=failed',headers});
    expect(failed.statusCode,failed.body).toBe(200);
    expect(failed.json().data.items).toMatchObject([{taskId:scenario.taskId,userId:scenario.userId,
      resourceId:scenario.resourceId,state:'failed',computeDevice:'cuda:0',computeQos:'best-effort',processingMs:null,
      acceptedAt:expect.any(String),errorCode:'FUNASR_TRANSCRIPTION_FAILED',tianlaiErrorCode:null}]);
    expect((await admin.inject({url:resourceFilter+'&state=succeeded',headers})).json().data.items).toEqual([]);

    const range = new URLSearchParams({from:startup.readyAt.toISOString(),limit:'1'});
    const page = (await admin.inject({url:listPath+'?'+range,headers})).json().data;
    expect(page.items).toMatchObject([{taskId:second.taskId,state:'succeeded',audioDurationMs:4523,processingMs:500}]);
    range.set('before',page.nextCursor.finishedAt);
    range.set('beforeTaskId',page.nextCursor.taskId);
    expect((await admin.inject({url:listPath+'?'+range,headers})).json().data.items)
      .toMatchObject([{taskId:scenario.taskId,state:'failed'}]);

    const summaryRange = new URLSearchParams({
      userId:second.userId,from:startup.readyAt.toISOString(),
      to:new Date(Date.parse(page.items[0].finishedAt)+1000).toISOString(),
    });
    const summary = await admin.inject({url:'/admin/api/v1/asr/transcription-log-summary?'+summaryRange,headers});
    expect(summary.statusCode,summary.body).toBe(200);
    expect(summary.json().data).toMatchObject({completedTasks:1,successfulTasks:1,knownProcessingTasks:1,
      processingMs:500,audioDurationMs:4523});
    const pods = await admin.inject({url:'/admin/api/v1/asr/pod-startups?days=30',headers});
    expect(pods.statusCode,pods.body).toBe(200);
    expect(pods.json().data.items).toEqual(expect.arrayContaining([expect.objectContaining({
      podName:startup.podName,startupMs:30_000,containerStartupMs:10_000,deliveredTasks:2,lifetimeMs:expect.any(Number),
    })]));
    expect((await admin.inject({url:'/admin/api/v1/asr/pod-startups?days=31',headers})).statusCode).toBe(400);

    await root.query("UPDATE funasr_allocations SET gpu_idle_since=now()-interval '10 minutes' WHERE pod_name=$1",
      [startup.podName]);
    await vi.waitFor(async () => {
      expect((await root.query('SELECT state,pod_end_reason FROM funasr_allocations WHERE pod_name=$1',
        [startup.podName])).rows[0]).toEqual({state:'released',pod_end_reason:'released'});
    },{timeout:6000});
  },30_000);

  it('collects a finished remote result once when the Worker returns after the deadline', async () => {
    const scenario = await startWorkflow(await fakeFunAsr(false, false), undefined, { assetIndexing: true });
    await scenario.dispatchDue();
    await vi.waitFor(async () => expect(await scenario.state()).toBe('waiting_external'), { timeout: 5000 });
    await scenario.restartWorker();
    await root.query("UPDATE funasr_jobs SET deadline_at=now()-interval '1 second' WHERE task_id=$1", [scenario.taskId]);
    await scenario.makeDue();
    const revision = await scenario.finish();
    expect(scenario.funasr.calls.submitted).toBe(1);
    expect(scenario.funasr.calls.resultRequests).toHaveLength(1);
    expect(scenario.funasr.calls.acked).toHaveLength(1);
    expect(await scenario.funasr.deliver()).toBe(204);
    expect(await transcriptIndexIntents(scenario.userId)).toEqual([
      { source_revision: revision, state: 'queued', intent_status: 'pending' },
    ]);
  }, 15_000);

  it('waits without a result query and falls back to one GET and ACK after a worker restart', async () => {
    const scenario = await workflow(false);
    await scenario.dispatchDue();
    await vi.waitFor(async () => {
      scenario.funasr.verify();
      await scenario.dispatchIfDue();
      expect(scenario.funasr.calls.acceptanceAt).toBeGreaterThan(0);
      expect(await scenario.state()).toBe('waiting_external');
    }, { timeout: 3000 });
    const {rows:[deadline]}=await root.query<{poll_at:string;wait_ms:number}>(`
      SELECT poll_at::text,extract(epoch FROM poll_at-gpu_accepted_at)::double precision*1000 AS wait_ms
      FROM funasr_jobs WHERE task_id=$1`,[scenario.taskId]);
    expect(deadline).toMatchObject({wait_ms:1000});
    expect(await scenario.dispatchIfDue()).toBe(false);
    expect(scenario.funasr.calls.resultRequests).toEqual([]);
    await scenario.restartWorker();
    await scenario.finish();
    await vi.waitFor(() => expect(scenario.funasr.calls.acked).toEqual([{ event_id: scenario.funasr.eventId }]), { timeout: 5000 });
    const { calls } = scenario.funasr;
    expect(calls.submitted).toBe(1);
    expect(calls.resultRequests).toHaveLength(1);
    const pollAttempt=await root.query(`SELECT attempt_no,started_at >= $2::timestamptz AS due
      FROM task_attempts WHERE task_id=$1 AND attempt_no>1 ORDER BY attempt_no LIMIT 1`,[scenario.taskId,deadline!.poll_at]);
    expect(pollAttempt.rows).toEqual([{attempt_no:2,due:true}]);
    await scenario.waitForIdleRelease();
  }, 20_000);

  it('skips loading voiceprint segments for accounts with voiceprint disabled', async () => {
    const provider = await fakeFunAsr(true, false, audio, [
      { start_ms: 0, end_ms: 4800, speaker_id: 'speaker_0', text: firstSegment },
    ]);
    const scenario = await startWorkflow(provider, undefined, { voiceprintEnv: {
      VOICEPRINT_BASE_URL: 'http://127.0.0.1:1', VOICEPRINT_API_TOKEN: 'voiceprint-fixture-token',
      VOICEPRINT_THRESHOLD: '0.5', VOICEPRINT_MARGIN: '0.05', VOICEPRINT_ASR_ENABLED: 'true',
      MILVUS_ADDRESS: '127.0.0.1:1', MILVUS_USERNAME: 'fixture', MILVUS_PASSWORD: 'fixture',
    } });
    const userId = scenario.headers['x-huahuo-user-id']!;
    await root.query(`INSERT INTO account_memberships(membership_id,user_id,level_code,status,policy_version,source,expires_at,voiceprint_enabled)
      VALUES($1,$2,'pro','active','fixture','test',now()+interval '1 day',false)
      ON CONFLICT (user_id) DO UPDATE SET voiceprint_enabled=false`, [randomUUID(), userId]);

    const input = vi.spyOn(FunAsrStore.prototype, 'voiceprintInput');
    const roster = vi.spyOn(voiceprintMatching.VoiceprintMatching.prototype, 'authorizedRoster');
    cleanup.push(async () => { input.mockRestore(); roster.mockRestore(); });
    await scenario.finish();

    expect(input).not.toHaveBeenCalled();
    expect((await root.query("SELECT 1 FROM tasks WHERE kind='voiceprint.match-transcript' AND external_reference=$1",
      [scenario.taskId])).rowCount).toBe(0);
    expect(roster).not.toHaveBeenCalled();
  }, 30_000);

  it.each(['callback', 'poll', 'callback-during-poll', 'callback-during-finish'] as const)('associates authorized voiceprints after %s', async delivery => {
    const early = delivery === 'callback';
    const voiceprintEnv = {
      VOICEPRINT_BASE_URL: fixtureDir ? process.env.TEST_VOICEPRINT_BASE_URL : 'http://127.0.0.1:1',
      VOICEPRINT_API_TOKEN: fixtureDir ? process.env.VOICEPRINT_API_TOKEN : 'voiceprint-fixture-token',
      VOICEPRINT_THRESHOLD: '0.5', VOICEPRINT_MARGIN: '0.05', VOICEPRINT_ASR_ENABLED: 'true',
      ...(fixtureDir ? localMilvus
        : { MILVUS_ADDRESS: '127.0.0.1:1', MILVUS_USERNAME: 'fixture', MILVUS_PASSWORD: 'fixture' }),
    };
    let holdPut: (() => Promise<void>) | undefined;
    let holdRecognition: (() => Promise<void>) | undefined;
    let busyMatches = 0;
    const matchOrder: string[] = [];
    const templates = new Map<string, Map<string, Template>>();
    const removeTemplates = async (ids: readonly string[]) => {
      for (const roster of templates.values()) for (const id of ids) roster.delete(id);
    };
    if (!fixtureDir) {
      const real = voiceprintMatching.createVoiceprints;
      const stub = vi.spyOn(voiceprintMatching, 'createVoiceprints').mockImplementation((config, pool) => {
        const voiceprints = real(config, pool);
        vi.spyOn(voiceprints.inference, 'model').mockResolvedValue('fixture-192');
        vi.spyOn(voiceprints.inference, 'embed').mockResolvedValue({
          modelId: 'fixture-192', vector: [1, ...Array<number>(191).fill(0)],
        });
        vi.spyOn(voiceprints.inference, 'recognize').mockImplementation(async (clip, _model, candidates) => {
          if (clip.type === '') await holdRecognition?.();
          if (clip.type === '' && delivery === 'poll') {
            const speaker = await clip.text();
            matchOrder.push(speaker);
            if (speaker === '0' && matchOrder.length === 1) throw new DomainError(503, 'VOICEPRINT_SERVICE_UNAVAILABLE');
          }
          if (await clip.text() === '5000') {
            if (delivery === 'callback-during-poll' && clip.type === '' && busyMatches++ === 0) {
              throw new DomainError(429, 'VOICEPRINT_SERVICE_BUSY');
            }
            return { status: 'unknown', personId: null, score: 0.1 };
          }
          return { status: 'matched', personId: candidates[0]!.personId, score: 0.95 };
        });
        vi.spyOn(voiceprints.store, 'put').mockImplementation(async (userId, id, template) => {
          await holdPut?.();
          const roster = templates.get(userId) ?? new Map();
          roster.set(id, template);
          templates.set(userId, roster);
        });
        vi.spyOn(voiceprints.store, 'candidates').mockImplementation(async (userId, model, refs) =>
          refs.flatMap(({ id }) => {
            const template = templates.get(userId)?.get(id);
            return template?.modelId === model ? [template] : [];
          }));
        vi.spyOn(voiceprints.store, 'remove').mockImplementation(removeTemplates);
        vi.spyOn(voiceprints.store, 'removeLegacy').mockResolvedValue(undefined);
        return voiceprints;
      });
      const decoder = vi.spyOn(voiceprintAudio, 'decodeVoiceprintClip').mockImplementation(async (_file, windows) =>
        new Blob([String(windows[0]!.startMs)]));
      cleanup.push(async () => { stub.mockRestore(); decoder.mockRestore(); });
    }
    const sample = (name: string, fallback: Buffer = audio) => fixtureDir ? readFile(join(fixtureDir, name)) : Promise.resolve(fallback);
    const recording = await sample('asr.wav');
    const provider = await fakeFunAsr(early, false, recording, [
      { start_ms: 0, end_ms: 4800, speaker_id: 'speaker_0', text: firstSegment },
      { start_ms: 5000, end_ms: 10_200, speaker_id: 'speaker_1', text: secondSegment },
    ], { callbackDuringPoll: delivery === 'callback-during-poll', pendingAtDeadline: delivery === 'callback-during-finish' });
    const scenario = await startWorkflow(provider, undefined, { voiceprintEnv, sample: recording });
    const { api, headers } = scenario;
    const userId = headers['x-huahuo-user-id']!;
    const personId = randomUUID(), url = '/internal/v1/voiceprints/' + personId;
    const enrollmentId = await scenario.audioResource(userId, await sample('enroll.wav'));
    const sameId = await scenario.audioResource(userId, await sample('speaker1_b_cn_16k.wav'));
    const otherId = await scenario.audioResource(userId, await sample('speaker2_a_cn_16k.wav', Buffer.from('5000')));
    const otherUser = await insertFixtureUser(root);
    const otherHeaders = fixtureScopeHeaders(await insertFixtureSession(root, otherUser));
    const otherOwnedClip = await scenario.audioResource(otherUser, await sample('speaker1_b_cn_16k.wav'));
    const enroll = (owner: typeof headers, resourceId = enrollmentId) => api.inject({
      method: 'PUT', url, headers: owner, payload: { resourceId, consentVersion: 'v1' },
    });
    const match = (owner: typeof headers, resourceId: string) => api.inject({
      method: 'POST', url: '/internal/v1/voiceprints/match', headers: owner, payload: { resourceId, personIds: [personId] },
    });
    const forget = () => api.inject({ method: 'DELETE', url, headers });
    expect((await enroll(otherHeaders)).statusCode).toBe(404);
    try {
      const created = await enroll(headers);
      expect(created.statusCode, created.body).toBe(200);
      expect(created.json().data).toEqual({ personId, modelId: expect.any(String) });
      await root.query(`INSERT INTO account_memberships(membership_id,user_id,level_code,status,policy_version,source,expires_at,voiceprint_enabled)
        VALUES($1,$2,'pro','active','fixture','test',now()+interval '1 day',true)
        ON CONFLICT (user_id) DO UPDATE SET level_code='pro',status='active',expires_at=excluded.expires_at,voiceprint_enabled=true`,
      [randomUUID(), userId]);
      await root.query(`INSERT INTO voiceprint_people(user_id,person_id,is_self,display_name,consent_version,consented_at)
        VALUES($1,$2,false,'芋圆','v1',now())`, [userId, personId]);
      expect((await match(headers, sameId)).json().data).toMatchObject({ status: 'matched', personId });
      expect((await match(headers, otherId)).json().data).toMatchObject({ status: 'unknown', personId: null });
      expect((await match(otherHeaders, otherOwnedClip)).json().data).toMatchObject({ status: 'unknown', personId: null });
      expect((await match(otherHeaders, sameId)).statusCode).toBe(404);
      let lateCallback: Promise<number> | undefined;
      if (delivery === 'callback-during-finish') {
        await scenario.dispatchDue();
        await vi.waitFor(async () => {
          expect(provider.calls.submitted).toBe(1);
          expect(await scenario.state()).toBe('waiting_external');
        });
        const forTask = FunAsrStore.prototype.forTask;
        let scheduled = false;
        const observe = vi.spyOn(FunAsrStore.prototype, 'forTask').mockImplementation(async function (this: FunAsrStore, tx, taskId) {
          const job = await forTask.call(this, tx, taskId);
          // Deliver the receipt between the expired-task snapshot and finalization.
          if (taskId === scenario.taskId && !job.event_id && !scheduled) {
            scheduled = true;
            afterCommit(tx, async () => { lateCallback = provider.deliver(); await lateCallback; });
          }
          return job;
        });
        cleanup.push(async () => { observe.mockRestore(); });
        await root.query("UPDATE funasr_jobs SET deadline_at=now()-interval '1 second' WHERE task_id=$1", [scenario.taskId]);
        await scenario.makeDue();
      }
      if (!fixtureDir) {
        let entered!: () => void, release!: () => void;
        const started = new Promise<void>(resolve => { entered = resolve; });
        const barrier = new Promise<void>(resolve => { release = resolve; });
        holdRecognition = () => { entered(); return barrier; };
        const completion = scenario.finish();
        try {
          await Promise.race([started, completion.then(() => { throw new Error('VOICEPRINT_PUBLISHED_EARLY'); })]);
          await expectVoiceprintProcessing(scenario);
        } finally {
          holdRecognition = undefined;
          release();
          await completion;
        }
      } else await scenario.finish();
      if (delivery === 'callback-during-finish') {
        expect(await lateCallback).toBe(204);
        expect(provider.calls.resultRequests).toHaveLength(1);
      }
      if (!fixtureDir && delivery === 'callback-during-poll') {
        expect((await root.query("SELECT state FROM tasks WHERE id=$1", [scenario.taskId])).rows[0]?.state)
          .toBe('succeeded');
      }
      await vi.waitFor(async () => {
        const { rows } = await root.query(`SELECT state,attempt_no-resume_count AS attempts FROM tasks
          WHERE kind='voiceprint.match-transcript' AND external_reference=$1`, [scenario.taskId]);
        expect(rows).toEqual([{ state: 'succeeded', attempts: 1 }]);
      }, { timeout: 8000 });
      if (!fixtureDir && delivery === 'callback-during-poll') expect(busyMatches).toBe(2);
      if (!fixtureDir && delivery === 'poll') expect(matchOrder).toEqual(['0', '5000', '0']);
      expect((await root.query(`SELECT transcript->'speakers' AS speakers FROM content_asset_audio_transcripts WHERE transcription_id=$1`,
        [scenario.taskId])).rows[0]?.speakers).toEqual([{ speakerId: 'speaker_0', personId }, { speakerId: 'speaker_1' }]);
      const named = await root.query(`SELECT transcript->'segments'->0->>'speakerName' AS name,
        transcript->'segments'->1->>'speakerName' AS other FROM content_asset_audio_transcripts WHERE transcription_id=$1`,
      [scenario.taskId]);
      expect(named.rows[0]).toEqual({ name: '芋圆', other: null });
      const rawReceipt = (await root.query("SELECT delivery,transcript->'speakers' AS speakers FROM funasr_jobs WHERE task_id=$1",
        [scenario.taskId])).rows[0];
      expect(rawReceipt).toEqual({ delivery: delivery === 'poll' ? 'poll' : 'callback', speakers: [
        { speakerId: 'speaker_0', personId: 'unverified', displayName: '上游姓名' },
        { speakerId: 'speaker_1', personId: 'unverified_other' },
      ] });
      if (!fixtureDir && early) {
        async function whileWriting(check: () => Promise<void>) {
          let markStarted!: () => void, resume!: () => void;
          const started = new Promise<void>(resolve => { markStarted = resolve; });
          const release = new Promise<void>(resolve => { resume = resolve; });
          holdPut = () => { markStarted(); return release; };
          const inFlight = enroll(headers);
          try {
            await Promise.race([started, inFlight.then(response => { throw new Error(response.body); })]);
            await check();
          } finally {
            holdPut = undefined;
            resume();
          }
          return inFlight;
        }
        expect((await whileWriting(async () => {
          expect((await enroll(headers, randomUUID())).statusCode).toBe(404);
        })).statusCode).toBe(200);

        const revoked = await whileWriting(async () => {
          expect((await forget()).statusCode).toBe(200);
          expect((await match(headers, sameId)).json().data).toMatchObject({ status: 'unknown', personId: null });
          await root.query(`UPDATE voiceprint_templates SET cleanup_after=clock_timestamp()-interval '1 second'
            WHERE user_id=$1 AND person_id=$2 AND state='retired'`, [userId, personId]);
          await new VoiceprintRoster(root, { remove: removeTemplates }).cleanup(userId, personId);
          expect((await root.query('SELECT 1 FROM voiceprint_templates WHERE user_id=$1 AND person_id=$2',
            [userId, personId])).rowCount).toBe(0);
        });
        expect(revoked.json().error.code).toBe('VOICEPRINT_ENROLLMENT_SUPERSEDED');
        expect(templates.get(userId)?.size).toBe(0);
      }
    } finally {
      const removed = await forget();
      expect(removed.statusCode, removed.body).toBe(200);
    }
    expect((await match(headers, sameId)).json().data).toMatchObject({ status: 'unknown', personId: null });
  }, 60_000);

  it.each(['unknown','empty-roster','short-audio','legacy-receipt','queued-timeout','partial-timeout','ack-outage'] as const)(
    'publishes the transcript when voiceprint matching settles with %s', async mode => {
      const voiceprintEnv = {
        VOICEPRINT_BASE_URL: 'http://127.0.0.1:1', VOICEPRINT_API_TOKEN: 'voiceprint-fixture-token',
        VOICEPRINT_THRESHOLD: '0.5', VOICEPRINT_MARGIN: '0.05', VOICEPRINT_ASR_ENABLED: 'true',
        MILVUS_ADDRESS: '127.0.0.1:1', MILVUS_USERNAME: 'fixture', MILVUS_PASSWORD: 'fixture',
      };
      const personId = randomUUID(), modelId = 'fixture-192';
      const recognized: string[] = [];
      let releaseLate!: () => void;
      const blocked = new Promise<void>(resolve => { releaseLate = resolve; });
      const create = voiceprintMatching.createVoiceprints;
      const stub = vi.spyOn(voiceprintMatching, 'createVoiceprints').mockImplementation((config,pool) => {
        const voiceprints = create(config,pool);
        vi.spyOn(voiceprints.inference,'model').mockResolvedValue(modelId);
        vi.spyOn(voiceprints.store,'candidates').mockImplementation(async (_user,model,refs) =>
          refs.map(ref => ({personId:ref.personId,modelId:model,vector:[1,...Array<number>(191).fill(0)]})));
        vi.spyOn(voiceprints.inference,'recognize').mockImplementation(async clip => {
          const speaker = await clip.text();
          recognized.push(speaker);
          if (mode === 'partial-timeout') {
            if (speaker === '5000') await blocked;
            return {status:'matched',personId,score:0.9};
          }
          return {status:'unknown',personId:null,score:0.1};
        });
        return voiceprints;
      });
      const decode = vi.spyOn(voiceprintAudio,'decodeVoiceprintClip').mockImplementation(async (_file,windows) =>
        new Blob([String(windows[0]!.startMs)]));
      cleanup.push(async () => { stub.mockRestore(); decode.mockRestore(); });

      const video = mode === 'queued-timeout' ? Buffer.from('voiceprint-video-fixture') : undefined;
      const sample = video ? Buffer.alloc(76,0x55) : audio;
      if (video) {
        const convert = vi.spyOn(nativeAudio,'extractLocalAudio').mockImplementation(async (_source,destination) => {
          await writeFile(destination,sample,{flag:'wx'});
        });
        cleanup.push(async () => { convert.mockRestore(); });
      }
      const provider = await fakeFunAsr(mode !== 'ack-outage',false,sample,[
        {start_ms:0,end_ms:mode==='short-audio'?1000:4800,speaker_id:'speaker_0',text:firstSegment},
        {start_ms:5000,end_ms:mode==='short-audio'?6000:10200,speaker_id:'speaker_1',text:secondSegment},
      ]);
      if (mode === 'ack-outage') provider.controls.ackAvailable = false;
      const scenario = await startWorkflow(provider,undefined,{voiceprintEnv,video,taskCredits:1,assetIndexing:true});
      const {taskId,userId,api,assetPath,headers,contentAssetId} = scenario;
      await root.query(`INSERT INTO account_memberships(membership_id,user_id,level_code,status,policy_version,source,expires_at,voiceprint_enabled)
        VALUES($1,$2,'pro','active','fixture','test',now()+interval '1 day',true)
        ON CONFLICT(user_id) DO UPDATE SET voiceprint_enabled=true`,[randomUUID(),userId]);
      if (mode !== 'empty-roster') {
        await root.query(`INSERT INTO voiceprint_people(user_id,person_id,is_self,display_name,consent_version,consented_at)
          VALUES($1,$2,true,'我','v1',now())`,[userId,personId]);
        await root.query(`INSERT INTO voiceprint_templates(template_id,user_id,person_id,model_id,state)
          VALUES($1,$2,$3,$4,'active')`,[randomUUID(),userId,personId,modelId]);
      }
      if (mode === 'legacy-receipt') {
        // Emulate a task accepted by the old API during a Worker-first rollout.
        await root.query(`UPDATE task_inputs SET body=(body::jsonb-'waitForVoiceprint')::text
          WHERE id=(SELECT input_id FROM tasks WHERE id=$1)`,[taskId]);
      }
      if (mode === 'queued-timeout') await root.query("UPDATE voiceprint_dispatch SET resume_after='infinity' WHERE id=true");
      if (mode === 'partial-timeout') {
        const source = [randomUUID(),'sample.wav'].map(value => Buffer.from(value).toString('base64url')).join('.');
        await root.query("UPDATE content_assets SET source_kind='recorder_card',source_id=$2 WHERE content_asset_id=$1",[contentAssetId,source]);
      }
      const matching = async () => (await root.query(`SELECT id,state,error_code FROM tasks
        WHERE kind='voiceprint.match-transcript' AND external_reference=$1`,[taskId])).rows[0];
      const timeout = mode === 'queued-timeout' || mode === 'partial-timeout';
      try {
        if (timeout) {
          await vi.waitFor(async () => {
            await scenario.dispatchIfDue();
            expect(await matching()).toMatchObject({state:mode==='queued-timeout'?'waiting_external':'running'});
            if (mode === 'partial-timeout') expect(recognized).toEqual(['0','5000']);
            // The ASR provider has been settled and its compute is free while the result remains gated.
            expect((await root.query('SELECT finished_at,asset_applied FROM funasr_jobs WHERE task_id=$1',[taskId])).rows[0])
              .toEqual({finished_at:expect.any(Date),asset_applied:false});
          },{timeout:8000,interval:50});
          await expectVoiceprintProcessing(scenario);
          expect(await transcriptIndexIntents(userId)).toEqual([]);
          if (video) expect(await mediaTitleTasks(userId)).toEqual([]);
          await root.query(`UPDATE tasks SET created_at=clock_timestamp()-$2*interval '1 millisecond' WHERE id=$1`,
            [(await matching()).id,voiceprintMatchTimeoutMs+1000]);
          await scenario.makeDue();
        } else if (mode === 'ack-outage') {
          await vi.waitFor(async () => {
            await scenario.dispatchIfDue();
            expect(await matching()).toMatchObject({state:'succeeded'});
            expect((await api.inject({url:assetPath,headers})).json().data.contentStatus).toBe('ready');
            expect(await scenario.state()).toBe('waiting_external');
          },{timeout:8000,interval:50});
          provider.controls.ackAvailable = true;
          await scenario.makeDue();
        }
        const revision = await scenario.finish();
        if (video) expect(await mediaTitleTasks(userId)).toHaveLength(1);
        const detail = (await api.inject({url:assetPath,headers})).json().data;
        expect(detail.content.transcription.segments.map((s: {speakerNumber:number;speakerName:string|null}) =>
          ({speakerNumber:s.speakerNumber,speakerName:s.speakerName}))).toEqual([
          {speakerNumber:1,speakerName:mode==='partial-timeout'?'我':null},{speakerNumber:2,speakerName:null},
        ]);
        expect(await transcriptIndexIntents(userId)).toEqual([{source_revision:revision,state:'queued',intent_status:'pending'}]);
        expect((await root.query('SELECT status FROM credit_reservations WHERE task_id=$1',[taskId])).rows)
          .toEqual([{status:'committed'}]);
        if (timeout) {
          expect(await matching()).toMatchObject({state:'failed',error_code:'VOICEPRINT_MATCH_TIMEOUT'});
          if (mode === 'partial-timeout') {
            releaseLate();
            await scenario.restartWorker();
            const after = (await api.inject({url:assetPath,headers})).json().data;
            expect(after.etag).toBe(detail.etag);
            expect(after.content.transcription).toEqual(detail.content.transcription);
            expect((await root.query('SELECT speaker_links FROM funasr_jobs WHERE task_id=$1',[taskId])).rows[0].speaker_links)
              .toEqual([{speakerId:'speaker_0',personId,displayName:'我'}]);
            expect((await root.query(`SELECT 1 FROM tasks WHERE user_id=$1 AND kind='content-asset.recording-outline'`,[userId])).rowCount).toBe(1);
          } else expect(recognized).toEqual([]);
        } else if (mode==='unknown' || mode==='ack-outage') {
          expect(await matching()).toMatchObject({state:'succeeded',error_code:null});
          expect(recognized).toEqual(['0','5000']);
        } else {
          expect(await matching()).toBeUndefined();
          expect(recognized).toEqual([]);
        }
      } finally { releaseLate(); }
    },40_000);

  it('returns timed segments with speaker IDs on asset detail and keeps transcription reads text-only after edits', async () => {
    const scenario = await startWorkflow(await fakeFunAsr(true, false), undefined, { assetIndexing: true });
    const originalRevision = await scenario.finish();
    const { api, headers, assetPath, contentAssetId, resourceId, taskId } = scenario;
    const transcriptionPath = `${assetPath}/transcription`;
    const initialDetail = await api.inject({ method: 'GET', url: assetPath, headers });
    expect(initialDetail.statusCode).toBe(200);
    expect(initialDetail.json().data.durationMs).toBe('4523');
    const list = await api.inject({ url: '/api/v1/content-assets', headers, query: { assetKind: 'audio' } });
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json().data.items).toContainEqual(expect.objectContaining({ contentAssetId, originalResourceId: resourceId, durationMs: '4523' }));
    expect(initialDetail.json().data.content.transcription.segments).toEqual([
      { segmentId: `${taskId}:0`, startMs: 0, endMs: 2000, text: firstSegment, revision: 0, speakerId: 'speaker_0', speakerNumber: 1, speakerName: null },
      { segmentId: `${taskId}:1`, startMs: 2100, endMs: 4523, text: secondSegment, revision: 0, speakerId: 'speaker_1', speakerNumber: 2, speakerName: null },
    ]);
    const result = await api.inject({ method: 'GET', url: transcriptionPath, headers });
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toEqual({
      success: true, traceId: expect.any(String),
      data: {
        contentAssetId, title: '测试录音', sourceKind: 'home_upload',
        createdAt: expect.any(String), contentStatus: 'ready', transcriptionId: taskId,
        resourceId, durationMs: 4523, language: 'zh', contentRevision: '0', text: scenario.funasr.originalText,
      },
    });
    const segmentId = `${taskId}:0`;
    const patchUrl = `${transcriptionPath}/segments/${segmentId}`;
    const edit = { text: '这是用户修改后的内容。', revision: 0 };
    const patchHeaders = { ...headers, 'idempotency-key': randomUUID() };
    const saved = await api.inject({ method: 'PATCH', url: patchUrl, headers: patchHeaders, payload: edit });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).toMatchObject({ success: true, data: { segmentId, text: edit.text, revision: 1 } });
    const replay = await api.inject({ method: 'PATCH', url: patchUrl, headers: patchHeaders, payload: edit });
    expect(replay.statusCode, replay.body).toBe(200);
    expect(replay.json().data).toEqual(saved.json().data);

    const stale = await api.inject({
      method: 'PATCH', url: patchUrl, headers: { ...headers, 'idempotency-key': randomUUID() },
      payload: { text: '过时的修改', revision: 0 },
    });
    expect(stale.statusCode, stale.body).toBe(409);
    expect(stale.json().error.code).toBe('TRANSCRIPT_SEGMENT_REVISION_CONFLICT');

    const updated = await api.inject({ method: 'GET', url: transcriptionPath, headers });
    expect(updated.statusCode, updated.body).toBe(200);
    const editedText = `${edit.text}\n\n${secondSegment}`;
    expect(updated.json().data).toEqual({ ...result.json().data, contentRevision: '1', text: editedText });
    const savedSegments = (await root.query(`SELECT transcript->'segments' AS segments
      FROM content_asset_audio_transcripts WHERE transcription_id=$1`, [taskId])).rows[0]?.segments;
    expect(savedSegments).toEqual([
      { startMs: 0, endMs: 2000, speakerId: 'speaker_0', originalText: firstSegment, text: edit.text, revision: 1 },
      { startMs: 2100, endMs: 4523, speakerId: 'speaker_1', text: secondSegment },
    ]);
    const versions = saved.json().data;
    expect(versions.contentRevision).toBe('1');
    expect(versions.rawPartRevisionId).not.toBe(originalRevision);
    expect(versions.etag).not.toBe(initialDetail.json().data.etag);
    const raw = await api.inject({ url: assetPath + '/parts/raw', headers });
    expect(raw.json().data).toMatchObject({contentMarkdown:editedText, partRevisionId:versions.rawPartRevisionId, etag:versions.etag});
    expect(await transcriptIndexIntents(scenario.userId)).toEqual([
      { source_revision: originalRevision, state: 'queued', intent_status: 'pending' },
      { source_revision: versions.rawPartRevisionId, state: 'queued', intent_status: 'pending' },
    ]);
    const overwrite = await api.inject({method:'PATCH', url:assetPath,
      headers:{...headers,'if-match':versions.etag,'x-idempotency-key':randomUUID()},
      payload:{parts:{raw:'绕过分段'}}});
    expect(overwrite.statusCode, overwrite.body).toBe(409);
    expect(overwrite.json().error.code).toBe('TRANSCRIPT_SEGMENT_EDIT_REQUIRED');
    const fullText = await api.inject({ method: 'GET', url: `${transcriptionPath}/text`, headers });
    expect(fullText.statusCode, fullText.body).toBe(200);
    expect(fullText.json().data).toEqual({ transcriptionId: taskId, contentRevision: '1', text: editedText });
    await root.query(`UPDATE resources SET meta=jsonb_set(meta,'{durationMs}','5000') WHERE resource_id=$1`, [resourceId]);
    const assetDetail = await api.inject({ method: 'GET', url: assetPath, headers });
    expect(assetDetail.statusCode, assetDetail.body).toBe(200);
    expect(assetDetail.json().data).toMatchObject({
      contentStatus: 'ready', durationMs: '5000', rawPartRevisionId: expect.any(String),
      content: { text: editedText, format: 'text', transcription: { transcriptionId: taskId, contentRevision: '1', durationMs: 4523, language: 'zh' } },
    });
    expect(assetDetail.json().data.content.transcription.segments).toEqual([
      { segmentId: `${taskId}:0`, startMs: 0, endMs: 2000, text: edit.text, revision: 1, speakerId: 'speaker_0', speakerNumber: 1, speakerName: null },
      { segmentId: `${taskId}:1`, startMs: 2100, endMs: 4523, text: secondSegment, revision: 0, speakerId: 'speaker_1', speakerNumber: 2, speakerName: null },
    ]);

    const otherUserId = await insertFixtureUser(root);
    const otherHeaders = fixtureScopeHeaders(await insertFixtureSession(root, otherUserId));
    expect((await api.inject({ method: 'GET', url: assetPath, headers: otherHeaders })).statusCode).toBe(404);
    expect((await api.inject({ method: 'GET', url: transcriptionPath, headers: otherHeaders })).statusCode).toBe(404);
    expect((await api.inject({
      method: 'PATCH', url: patchUrl, headers: { ...otherHeaders, 'idempotency-key': randomUUID() },
      payload: { text: '非所有者修改', revision: 1 },
    })).statusCode).toBe(404);
  }, 20_000);

  it('renames a single segment or a whole speaker in a historical recording without altering the original result', async () => {
    const sample = [
      { speaker_id: 'speaker_12', text: '第一段。' },
      { speaker_id: null, text: '第二段。' },
      { speaker_id: 'speaker_12', text: '第三段。' },
      { speaker_id: 'speaker_3', text: '第四段。' },
    ].map((segment, index) => ({ ...segment, start_ms: index * 1000, end_ms: (index + 1) * 1000 }));
    const { api, headers, assetPath, contentAssetId, taskId, finish } =
      await startWorkflow(await fakeFunAsr(true, false, audio, sample));
    await finish();
    await root.query('DELETE FROM content_asset_audio_transcripts WHERE content_asset_id=$1', [contentAssetId]);
    const rawReceipt = async () => (await root.query('SELECT transcript FROM funasr_jobs WHERE task_id=$1', [taskId])).rows[0]?.transcript;
    const receipt = await rawReceipt();
    const detail = async () => {
      const response = await api.inject({ url: assetPath, headers });
      expect(response.statusCode, response.body).toBe(200);
      return response.json().data;
    };
    const original = await detail();
    const initial = original.content.transcription.segments;
    expect(initial.map((segment: { speakerNumber: number | null }) => segment.speakerNumber)).toEqual([1, null, 1, 2]);
    const rename = (etag: string, payload: object, key = randomUUID().toString(), auth = headers) => api.inject({
      method: 'PATCH', url: `${assetPath}/transcription/speaker-name`,
      headers: { ...auth, 'if-match': etag, 'x-idempotency-key': key }, payload,
    });
    const single = { scope: 'segment', segmentId: initial[0].segmentId, speakerName: '  单段名称  ' };
    const group = { scope: 'speaker', speakerId: 'speaker_12', speakerName: '嘉宾' };
    const other = fixtureScopeHeaders(await insertFixtureSession(root, await insertFixtureUser(root)));
    expect((await rename(original.etag, single, randomUUID(), other)).json().error.code).toBe('CONTENT_ASSET_NOT_FOUND');
    expect((await rename(original.etag, { ...single, speakerName: '  ' })).json().error.code).toBe('TRANSCRIPT_SPEAKER_NAME_INVALID');
    expect((await rename(original.etag, { ...single, segmentId: `${randomUUID()}:0` })).json().error.code).toBe('TRANSCRIPT_SEGMENT_NOT_FOUND');
    expect((await rename(original.etag, { ...group, speakerId: 'speaker_5' })).json().error.code).toBe('TRANSCRIPT_SPEAKER_NOT_FOUND');
    expect((await rename(original.etag, { ...group, speakerId: null })).statusCode).toBe(400);

    const key = randomUUID();
    const one = await rename(original.etag, single, key);
    expect(one.statusCode, one.body).toBe(200);
    const oneReceipt = one.json().data;
    expect(oneReceipt).toEqual({ etag: expect.any(String), speakerName: '单段名称', updatedSegmentCount: 1 });
    expect(oneReceipt.etag).not.toBe(original.etag);
    expect((await rename(original.etag, single, key)).json().data).toEqual(oneReceipt);
    expect((await rename(original.etag, group, key)).json().error.code).toBe('IDEMPOTENCY_CONFLICT');
    expect((await detail()).content.transcription.segments).toEqual([
      { ...initial[0], speakerName: '单段名称' }, initial[1], initial[2], initial[3],
    ]);

    const unknown = await rename(oneReceipt.etag, { ...single, segmentId: initial[1].segmentId, speakerName: '未知嘉宾' });
    expect(unknown.statusCode, unknown.body).toBe(200);
    const stale = await rename(oneReceipt.etag, group);
    expect(stale.statusCode, stale.body).toBe(412);
    expect(stale.json().error.code).toBe('CONTENT_ASSET_REVISION_MISMATCH');
    const all = await rename(unknown.json().data.etag, group);
    expect(all.statusCode, all.body).toBe(200);
    const allReceipt = all.json().data;
    expect(allReceipt).toEqual({ etag: expect.any(String), speakerName: '嘉宾', updatedSegmentCount: 2 });
    expect((await rename(allReceipt.etag, group)).json().data).toEqual({ ...allReceipt, updatedSegmentCount: 0 });

    const updated = await detail();
    expect(updated.etag).toBe(allReceipt.etag);
    expect(updated.content.transcription).toEqual({
      ...original.content.transcription, segments: [
        { ...initial[0], speakerName: '嘉宾' }, { ...initial[1], speakerName: '未知嘉宾' },
        { ...initial[2], speakerName: '嘉宾' }, initial[3],
      ],
    });
    expect(updated.content.text).toBe(original.content.text);
    expect(updated.parts).toEqual(original.parts);
    const saved = (await root.query(`SELECT transcript->'speakerNumbers' AS numbers
      FROM content_asset_audio_transcripts WHERE transcription_id=$1`, [taskId])).rows[0];
    expect(saved?.numbers).toEqual({ speaker_12: 1, speaker_3: 2 });
    expect(await rawReceipt()).toEqual(receipt);
  }, 20_000);

  it('updates the audio asset JSON for the last of 6000 segments and keeps the original result', async () => {
    const { api, headers, assetPath, contentAssetId, resourceId, taskId, finish, funasr } = await workflow(true, true);
    await finish();
    const original = async () => (await root.query(`SELECT xmin::text,segment_count,md5(transcript::text) AS digest
      FROM funasr_jobs WHERE task_id=$1`, [taskId])).rows[0];
    const before = await original();
    expect(before.segment_count).toBe(6000);
    const resultInfo = await root.query('SELECT digest,byte_count::int AS bytes FROM task_results WHERE task_id=$1', [taskId]);
    expect(resultInfo.rows).toEqual([{
      digest: createHash('sha256').update(funasr.originalText).digest('hex'), bytes: Buffer.byteLength(funasr.originalText),
    }]);
    const path = `${assetPath}/transcription`;
    const read = () => api.inject({ method: 'GET', url: path, headers });
    const result = await read();
    expect(result.statusCode).toBe(200);
    const { data } = result.json();
    expect(data).not.toHaveProperty('segments');
    expect(data).not.toHaveProperty('speakers');
    expect(data).toMatchObject({
      durationMs: 18_000_000, contentRevision: '0', text: funasr.originalText,
    });
    const segmentId = `${taskId}:5999`;
    const save = await api.inject({
      method: 'PATCH', url: `${path}/segments/${segmentId}`, headers: { ...headers, 'idempotency-key': randomUUID() },
      payload: { text: '第 6000 段，已校对。', revision: 0 },
    });
    expect(save.statusCode, save.body).toBe(200);
    expect(await original()).toEqual(before);
    const edits = await root.query('SELECT segment_index,revision FROM funasr_transcript_edits WHERE task_id=$1', [taskId]);
    expect(edits.rows).toEqual([]);
    const current = (await root.query(`SELECT transcription_id,resource_id,content_revision,
      transcript->>'text' AS text, transcript->'segments'->5999 AS segment,
      jsonb_array_length(transcript->'segments') AS segment_count, transcript->'speakers' AS speakers
      FROM content_asset_audio_transcripts WHERE content_asset_id=$1`, [contentAssetId])).rows[0];
    expect(current).toMatchObject({
      transcription_id: taskId, resource_id: resourceId, content_revision: '1', segment_count: 6000,
      segment: {
        startMs: 17_997_000, endMs: 18_000_000, speakerId: 'speaker_1',
        originalText: '第 6000 段原文。', text: '第 6000 段，已校对。', revision: 1,
      },
      speakers: expect.arrayContaining([{ speakerId: 'speaker_1', personId: 'person_123', displayName: '陈先生' }]),
    });
    const updated = (await read()).json().data;
    expect(updated.contentRevision).toBe('1');
    expect(updated.text).toBe(current?.text);
    expect(updated.text).toMatch(/第 6000 段，已校对。$/u);
    expect(updated).not.toHaveProperty('segments');
    expect(updated).not.toHaveProperty('speakers');
    const detail = await api.inject({ method: 'GET', url: assetPath, headers });
    expect(detail.statusCode).toBe(200);
    const { transcription } = detail.json().data.content;
    expect(transcription).not.toHaveProperty('speakers');
    expect(transcription.segments).toHaveLength(6000);
    expect(transcription.segments[5999]).toEqual({
      segmentId: `${taskId}:5999`, startMs: 17_997_000, endMs: 18_000_000, text: '第 6000 段，已校对。', revision: 1,
      speakerId: 'speaker_1', speakerNumber: 2, speakerName: null,
    });
  }, 20_000);

  it('reads legacy original text, materializes historical edits and preserves simultaneous edits', async () => {
    const { api, headers, assetPath, contentAssetId, taskId, finish, funasr } = await workflow(true);
    await finish();
    await root.query(`UPDATE content_asset_audio_transcripts SET segment_count=0,transcript=jsonb_set(transcript,'{segments}','[]')
      WHERE content_asset_id=$1`, [contentAssetId]);
    const untimed = await api.inject({ method: 'GET', url: assetPath, headers });
    expect(untimed.statusCode).toBe(200);
    expect(untimed.json().data.content).toMatchObject({ text: funasr.originalText, transcription: { segments: [] } });
    await root.query('DELETE FROM content_asset_audio_transcripts WHERE content_asset_id=$1', [contentAssetId]);
    await root.query(`UPDATE funasr_jobs SET transcript=transcript #- '{segments,1,speakerId}' WHERE task_id=$1`, [taskId]);
    const legacy = await api.inject({ method: 'GET', url: assetPath, headers });
    expect(legacy.statusCode).toBe(200);
    expect(legacy.json().data.durationMs).toBe('4523');
    expect(legacy.json().data.content.transcription.segments).toEqual([
      { segmentId: `${taskId}:0`, startMs: 0, endMs: 2000, text: firstSegment, revision: 0, speakerId: 'speaker_0', speakerNumber: 1, speakerName: null },
      { segmentId: `${taskId}:1`, startMs: 2100, endMs: 4523, text: secondSegment, revision: 0, speakerId: null, speakerNumber: null, speakerName: null },
    ]);
    const path = `${assetPath}/transcription`;
    const original = await api.inject({ method: 'GET', url: path, headers });
    expect(original.statusCode, original.body).toBe(200);
    expect(original.json().data).toMatchObject({ transcriptionId: taskId, contentRevision: '0', text: funasr.originalText });
    expect((await root.query('SELECT 1 FROM content_asset_audio_transcripts WHERE content_asset_id=$1', [contentAssetId])).rows).toEqual([]);

    await root.query(`INSERT INTO funasr_transcript_edits(task_id,segment_index,text,revision)
      VALUES($1,0,$2,2)`, [taskId, '历史校对文本。']);
    const backfill = await readFile(new URL('../../migrations/0005_materialize_legacy_audio_transcript_edits.sql', import.meta.url), 'utf8');
    await root.query(backfill);
    const before = await api.inject({ method: 'GET', url: path, headers });
    expect(before.statusCode, before.body).toBe(200);
    expect(before.json().data).toMatchObject({
      transcriptionId: taskId, contentRevision: '2', text: `历史校对文本。\n\n${secondSegment}`,
    });
    expect(before.json().data).not.toHaveProperty('segments');

    const save = (index: number, text: string, revision: number) => api.inject({
      method: 'PATCH', url: `${path}/segments/${taskId}:${index}`, headers: { ...headers, 'idempotency-key': randomUUID() },
      payload: { text, revision },
    });
    const [first, second] = await Promise.all([save(0, '再次校对。', 2), save(1, '第二段已校对。', 0)]);
    expect(first.statusCode, first.body).toBe(200);
    expect(second.statusCode, second.body).toBe(200);

    const after = await api.inject({ method: 'GET', url: path, headers });
    expect(after.statusCode, after.body).toBe(200);
    expect(after.json().data).toMatchObject({
      transcriptionId: taskId, contentRevision: '4', text: '再次校对。\n\n第二段已校对。',
    });
    await root.query(backfill);
    const saved = (await root.query(`SELECT content_revision, transcript->'segments' AS segments
      FROM content_asset_audio_transcripts WHERE transcription_id=$1`, [taskId])).rows[0];
    expect(saved).toMatchObject({
      content_revision: '4', segments: [
        { originalText: firstSegment, text: '再次校对。', revision: 3 },
        { originalText: secondSegment, text: '第二段已校对。', revision: 1 },
      ],
    });
  }, 20_000);
});

describe('ACS GPU handoff to the existing ACK FunASR pool', () => {
  it('uses the audio-ready time for GPU candidates, fallback demand and definite 429 delays',async()=>{
    const video=Buffer.from('old-chat-video-fixture'),wav=Buffer.alloc(80,0x55);
    const converter=vi.spyOn(nativeAudio,'extractLocalAudio').mockImplementation(async (source,destination)=>{
      expect(await readFile(source)).toEqual(video);
      await writeFile(destination,wav,{flag:'wx'});
    });
    cleanup.push(async()=>{converter.mockRestore();});
    const provider=await fakeCpuFunAsr(fakeAckNodePool(1),'cpu',undefined,wav);
    provider.controls.retryAfterSeconds=9;
    let ready=false;
    const gpu:FunAsrCompute={start:async()=>{},status:async()=>ready?{state:'ready',baseUrl:provider.base,slots:1,bestEffort:true}:{state:'starting'},
      release:async()=> 'released'};
    const scenario=await setupWorkflow(provider,undefined,{video,taskCredits:1,gpuCompute:gpu,gpuCallbacks:true,maxComputePods:1});
    const userId=await insertFixtureUser(root),headers=fixtureScopeHeaders(await insertFixtureSession(root,userId));
    const post=(url:string,payload:object)=>scenario.api.inject({method:'POST',url,headers:{...headers,'idempotency-key':randomUUID()},payload});
    const token=await post('/api/v1/media/upload-token',{fileName:'sample.mp4',mimeType:'video/mp4',sizeBytes:video.length});
    expect(token.statusCode,token.body).toBe(200);
    const upload=token.json().data;
    await scenario.oss!.uploadPart(upload.uploadUrl,video,upload.headers);
    const complete=await post('/api/v1/media/uploads/'+upload.uploadId+'/complete',{});
    expect(complete.statusCode,complete.body).toBe(200);
    const prepared=await post('/internal/v1/chat/attachments/prepare',{threadId:randomUUID(),messageId:randomUUID(),resourceId:upload.resourceId});
    expect(prepared.statusCode,prepared.body).toBe(202);
    const id=prepared.json().data.taskId;
    await root.query("UPDATE tasks SET created_at=now()-interval '1 day' WHERE id=$1",[id]);
    const job=async()=> (await root.query(`SELECT j.*,t.state,t.available_at FROM funasr_jobs j JOIN tasks t ON t.id=j.task_id WHERE t.id=$1`,[id])).rows[0];
    await vi.waitFor(async()=>{
      await scenario.dispatchIfDue(id);
      expect(await job()).toMatchObject({state:'queued',gpu_waiting_at:expect.any(Date),chat_audio_ready_at:expect.any(Date)});
    },{timeout:6500});
    const client=await root.connect(),waitMs=1980_000;
    const fallback=new FunAsrNodePoolStore(root,{regionId:'fixture',clusterId:'fixture',nodePoolId:'fixture'},true,waitMs);
    async function checkEligibility(expected:boolean){
      const found=(await client.query(gpuWaitingQuery('any',waitMs,128))).rows.some(row=>row.task_id===id);
      expect(found).toBe(expected);
      expect((await fallback.counts(client)).queued).toBe(Number(expected));
    }
    try{
      await client.query('BEGIN');
      await client.query("INSERT INTO funasr_allocations(id,provider,state,gpu_retry_at) VALUES($1,'acs','released',now()+interval '1 hour')",[randomUUID()]);
      await checkEligibility(true);
      await client.query("UPDATE funasr_jobs SET gpu_recovered_at=now()-interval '2 hours' WHERE task_id=$1",[id]);
      await checkEligibility(false);
      await client.query("UPDATE funasr_jobs SET gpu_recovered_at=now(),chat_audio_ready_at=now()-interval '2 hours' WHERE task_id=$1",[id]);
      await checkEligibility(true);
      await client.query("UPDATE funasr_jobs SET gpu_recovered_at=NULL,chat_audio_ready_at=now()-$2*interval '1 millisecond' WHERE task_id=$1",[id,waitMs]);
      await checkEligibility(false);
      await client.query("UPDATE funasr_jobs SET chat_audio_ready_at=NULL WHERE task_id=$1",[id]);
      await checkEligibility(false);
      await client.query('UPDATE tasks SET created_at=now() WHERE id=$1',[id]);
      await checkEligibility(true);
    }finally{await client.query('ROLLBACK');client.release();}
    ready=true;
    await vi.waitFor(async()=>{
      await scenario.dispatchIfDue(id);
      expect(await job()).toMatchObject({state:'queued',upload_attempts:1,base_url:null,gpu_waiting_at:expect.any(Date)});
    },{timeout:8000});
    const {rows:[timing]}=await root.query(`SELECT extract(epoch FROM j.gpu_waiting_at-a.finished_at)*1000 AS delay_ms
      FROM funasr_jobs j JOIN tasks t ON t.id=j.task_id JOIN task_attempts a ON a.task_id=t.id AND a.attempt_no=t.attempt_no
      WHERE j.task_id=$1`,[id]);
    expect(Number(timing.delay_ms)).toBeGreaterThanOrEqual(8500);
    expect(provider.calls.submissions).toHaveLength(1);
    await root.query('UPDATE tasks SET cancel_requested_at=now() WHERE id=$1',[id]);
    await scenario.dispatchClaimed(id);
    await vi.waitFor(async()=>expect((await job()).state).toBe('cancelled'));
  },20000);

  it('reads only indexed waiting jobs even with a large transcription history', async () => {
    const client = await root.connect();
    try {
      await client.query('BEGIN');
      // Synthetic task owner. The transactional fixture never exercises user lookup.
      const userId = randomUUID();
      await client.query(`WITH generated AS (
        SELECT gen_random_uuid() AS id,i FROM generate_series(1,53000) AS i
      ), inserted AS (
        INSERT INTO tasks(id,user_id,kind,queue,state,trace_id)
        SELECT id,$1,'content-asset.transcribe','transcription',CASE WHEN i<=50000 THEN 'failed' ELSE 'queued' END,
          'gpu-history-fixture' FROM generated RETURNING id
      )
      INSERT INTO funasr_jobs(task_id,submission_id,asset_id,resource_id,raw_revision_id,finished_at,gpu_enqueued_at,gpu_waiting_at,gpu_audio_seconds)
      SELECT g.id,gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),
        CASE WHEN g.i<=50000 THEN now() END,
        CASE WHEN g.i<=50000 THEN NULL WHEN g.i<=51000 THEN now()-interval '3 minutes' ELSE now() END,
        CASE WHEN g.i>50000 THEN now() END,CASE WHEN g.i%2=0 THEN 36 ELSE 1800 END
      FROM generated g JOIN inserted t ON t.id=g.id`, [userId]);
      await client.query('ANALYZE funasr_jobs, tasks');
      for (const [range, index] of [['aged', 'funasr_jobs_gpu_waiting'], ['short', 'funasr_jobs_gpu_short_waiting']] as const) {
        const query = gpuWaitingQuery(range, 600_000, 128);
        const explained = await client.query({ ...query, text: 'EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ' + query.text });
        const report = explained.rows[0]['QUERY PLAN'][0];
        const plan = JSON.stringify(report.Plan);
        expect(plan).toContain(index);
        expect(plan).not.toMatch(/"Node Type":"(?:Sort|Seq Scan)"/u);
        expect(report.Plan['Actual Rows']).toBe(128);
        console.log(JSON.stringify({ case: 'ASR dispatch query', range, history: 50_000, queued: 3000, rows: 128, index,
          executionMs: report['Execution Time'], sharedBlocks: report.Plan['Shared Hit Blocks'] + report.Plan['Shared Read Blocks'] }));
      }
    } finally {
      await client.query('ROLLBACK');
      client.release();
    }
  }, 20_000);

  it.each(['cuda:0', 'cpu'] as const)('recovers only the lost %s slot across Workers with mixed ACS devices', async firstDevice => {
    const ack = fakeAckNodePool(0);
    const providers = await Promise.all([fakeCpuFunAsr(fakeAckNodePool(1)), fakeCpuFunAsr(fakeAckNodePool(1))]);
    const allocations: string[] = [];
    const lost = new Set<string>();
    const released = new Set<string>();
    const compute: FunAsrCompute = {
      async start(id) { if (!allocations.includes(id)) allocations.push(id); },
      async status(id) {
        if (lost.has(id)) return { state: 'failed' };
        const provider = providers[allocations.indexOf(id) % 2];
        const otherDevice = firstDevice === 'cpu' ? 'cuda:0' : 'cpu';
        return provider ? { state: 'ready', baseUrl: provider.base, slots: 1, device: provider === providers[0] ? firstDevice : otherDevice,
          startup:{podName:'fixture-'+id,startedAt:new Date(Date.now()-1000),readyAt:new Date()} }
          : { state: 'missing' };
      },
      async selectedPodGone(id) { return lost.has(id); },
      async selectedEndpointMatches(id, baseUrl) {
        return !lost.has(id) && providers[allocations.indexOf(id) % 2]?.base === baseUrl;
      },
      async release(id) { released.add(id); return 'released'; },
    };
    const scenario = await setupWorkflow(providers[0]!, ack,
      { gpuCompute: compute, gpuCallbacks: true, maxComputePods: 2, replicas: 2, acsCpu: true });
    const first = await scenario.enqueue();
    await root.query("UPDATE resources SET meta=jsonb_build_object('durationMs',7200000) WHERE resource_id=$1", [first.resourceId]);
    const second = await scenario.enqueue();
    await root.query("UPDATE resources SET meta=jsonb_build_object('durationMs',36000) WHERE resource_id=$1", [second.resourceId]);
    async function pump(id: string, until: () => Promise<void>, replica = 0) {
      await vi.waitFor(async () => {
        await scenario.dispatchIfDue(id, replica);
        await until();
      }, { timeout: 18_000, interval: 80 });
    }
    await pump(first.taskId, async () => { expect(providers[0]!.accepted).toHaveLength(1); });
    expect(allocations).toHaveLength(1);
    await scenario.dispatchDue(second.taskId, 1);
    await vi.waitFor(async () => {
      expect((await root.query('SELECT gpu_enqueued_at FROM funasr_jobs WHERE task_id=$1', [second.taskId])).rows[0].gpu_enqueued_at).toBeInstanceOf(Date);
    });
    await root.query("UPDATE funasr_jobs SET gpu_enqueued_at=now()-interval '20 seconds' WHERE task_id=$1", [second.taskId]);
    await pump(second.taskId, async () => { expect(providers[1]!.accepted).toHaveLength(1); }, 1);
    expect(allocations).toHaveLength(2);
    expect(providers[0]!.calls.submissions).toHaveLength(1);
    expect(providers[1]!.calls.submissions).toHaveLength(1);

    lost.add(allocations[0]!);
    const original = providers[0]!.accepted[0]!;
    await pump(first.taskId, async () => {
      const { rows } = await root.query('SELECT gpu_recovered_at,remote_task_id FROM funasr_jobs WHERE task_id=$1', [first.taskId]);
      expect(rows[0]).toMatchObject({ gpu_recovered_at: expect.any(Date), remote_task_id: null });
    });
    expect(await providers[0]!.deliver(original)).toBe(404);
    expect(await providers[1]!.deliver(providers[1]!.accepted[0]!)).toBe(204);
    await scenario.finish(second);
    await pump(first.taskId, async () => {
      const [job] = (await root.query('SELECT remote_task_id FROM funasr_jobs WHERE task_id=$1', [first.taskId])).rows;
      expect(job.remote_task_id).toBeTruthy();
    });
    const replacement = providers.flatMap(provider => provider.accepted.map(result => ({ provider, result })))
      .find(({ result }) => ![original.taskId, providers[1]!.accepted[0]!.taskId].includes(result.taskId))!;
    expect(await replacement.provider.deliver(replacement.result)).toBe(204);
    await scenario.finish(first);
    await vi.waitFor(() => expect(released.size).toBe(allocations.length), { timeout: 10_000 });
    expect((await root.query('SELECT pod_ended_at,pod_end_reason FROM funasr_allocations WHERE id=$1',
      [allocations[0]])).rows[0]).toMatchObject({pod_ended_at:expect.any(Date),pod_end_reason:'abnormal'});
    expect((await root.query('SELECT recovered,upload_attempts FROM asr_transcription_logs WHERE task_id=$1',
      [first.taskId])).rows).toEqual([{recovered:true,upload_attempts:2}]);
  }, 65_000);

  it('recovers a confirmed lost BestEffort GPU on a new default allocation without repeating the original receipt', async () => {
    const ack = fakeAckNodePool(0);
    const providers = await Promise.all([fakeCpuFunAsr(fakeAckNodePool(1), 'cuda:0'), fakeCpuFunAsr(fakeAckNodePool(1), 'cuda:0')]);
    const allocations: { id: string; preferDefault: boolean }[] = [];
    const lost = new Set<string>();
    const released = new Set<string>();
    const selected = (id: string) => providers[allocations.findIndex(allocation => allocation.id === id)];
    const compute: FunAsrCompute = {
      async start(id, _signal, options?: { preferDefault?: boolean }) {
        if (!allocations.some(allocation => allocation.id === id)) allocations.push({ id, preferDefault: options?.preferDefault ?? false });
      },
      async status(id) {
        if (lost.has(id)) return { state: 'failed' };
        const provider = selected(id);
        const allocation = allocations.find(entry => entry.id === id);
        return provider ? { state: 'ready', baseUrl: provider.base, slots: 1, device: 'cuda:0', bestEffort: !allocation!.preferDefault,
          startup:{podName:'fixture-'+id,readyAt:new Date()} } : { state: 'missing' };
      },
      async selectedPodGone(id) { return lost.has(id); },
      async selectedEndpointMatches(id, baseUrl) { return !lost.has(id) && selected(id)?.base === baseUrl; },
      async release(id) { released.add(id); return 'released'; },
    };
    const scenario = await startWorkflow(providers[0]!, ack,
      { gpuCompute: compute, gpuCallbacks: true, maxComputePods: 1, acsCpu: true });
    const job = async () => (await root.query('SELECT j.*,t.state FROM funasr_jobs j JOIN tasks t ON t.id=j.task_id WHERE t.id=$1', [scenario.taskId])).rows[0];
    const pump = async (observe: () => Promise<void>) => vi.waitFor(async () => {
      await scenario.dispatchIfDue();
      await observe();
    }, { timeout: 18_000, interval: 80 });
    await pump(async () => { expect((await job()).remote_task_id).toBe(providers[0]!.accepted[0]?.taskId); expect(providers[0]!.accepted).toHaveLength(1); });
    expect(allocations).toEqual([{ id: expect.any(String), preferDefault: false }]);
    const original = providers[0]!.accepted[0]!;
    lost.add(allocations[0]!.id);
    await pump(async () => expect((await job()).gpu_recovered_at).toBeInstanceOf(Date));
    expect(await providers[0]!.deliver(original)).toBe(404);
    await pump(async () => { expect(providers[1]!.accepted).toHaveLength(1); expect((await job()).remote_task_id).toBe(providers[1]!.accepted[0]!.taskId); });
    expect(allocations).toHaveLength(2);
    expect(allocations[1]).toMatchObject({ id: expect.any(String), preferDefault: true });
    expect(providers[1]!.accepted[0]!.key).not.toBe(original.key);
    expect(await providers[1]!.deliver(providers[1]!.accepted[0]!)).toBe(204);
    await scenario.finish();
    expect((await root.query('SELECT count(*)::int n FROM task_results WHERE task_id=$1',[scenario.taskId])).rows[0].n).toBe(1);
    expect((await root.query('SELECT recovered,upload_attempts,compute_qos FROM asr_transcription_logs WHERE task_id=$1',[scenario.taskId])).rows[0])
      .toEqual({ recovered: true, upload_attempts: 2, compute_qos: 'default' });
    await vi.waitFor(() => expect(released).toEqual(new Set(allocations.map(allocation => allocation.id))), { timeout: 10_000 });
  }, 45_000);

  it.each(['equal', 'faster standard', 'faster best effort'])('prefers fast ready slots and protects recovered work (%s)', async speed => {
    const worker = poolFor({ ...migrateConfig, databaseUrl: database!.url('WORKER')!, poolMax: 1 });
    const [bestEffort, standard, ordinary, recovered] = Array.from({ length: 4 }, () => randomUUID()) as [string,string,string,string];
    const compute: FunAsrCompute = {
      start: vi.fn(),
      async status(id) {
        return { state: 'ready', baseUrl: id === bestEffort ? 'http://127.0.0.1:9801' : 'http://127.0.0.1:9802',
          slots: 2, device: 'cuda:0', bestEffort: id === bestEffort,
          candidate: speed === 'equal' ? undefined : {
            model: (id === standard) === (speed === 'faster standard') ? 'L20' : 'A10',
            zone: 'cn-beijing-i', driver: 'test', resources: { cpu: 6, memoryGiB: 24 },
            inference: { workers: 2, cpuThreads: 3, nanoBatchSize: 16 },
          } };
      },
      async release() { return 'released'; },
    };
    const pool = new AcsFunAsrPool(worker, compute, {maxPods: 2, idleMs: 1000, waitMs: 600_000, taskTimeoutMs: 1_800_000});
    try {
      await root.query("INSERT INTO funasr_allocations(id,provider) SELECT id,'acs' FROM unnest($1::uuid[]) id", [[bestEffort,standard]]);
      await root.query(`INSERT INTO tasks(id,user_id,kind,queue,state,trace_id)
        SELECT id,gen_random_uuid(),'content-asset.transcribe','transcription','queued','asr-recovery-tier' FROM unnest($1::uuid[]) id`, [[ordinary,recovered]]);
      await root.query(`INSERT INTO funasr_jobs(task_id,submission_id,asset_id,resource_id,raw_revision_id,gpu_enqueued_at,gpu_waiting_at,gpu_audio_seconds,gpu_recovered_at)
        SELECT id,gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),
          CASE WHEN id=$2 THEN now() ELSE now()-interval '1 second' END,now(),10800,
          CASE WHEN id=$2 THEN now() END FROM unnest($1::uuid[]) id`, [[ordinary,recovered],recovered]);
      await pool.collect();
      const { rows } = await root.query('SELECT task_id,allocation_id FROM funasr_jobs WHERE task_id=ANY($1::uuid[])', [[ordinary,recovered]]);
      expect(rows).toEqual(expect.arrayContaining([{task_id:ordinary,allocation_id:speed==='faster standard'?standard:bestEffort},
        {task_id:recovered,allocation_id:standard}]));
      expect(compute.start).not.toHaveBeenCalled();
    } finally { await worker.end(); }
  }, 10_000);

  it('uses an idle ACK CPU slot while a GPU is busy and promptly reuses a freed GPU slot', async () => {
    const ack = fakeAckNodePool(0);
    const cpu = await fakeCpuFunAsr(ack);
    const gpu = await fakeCpuFunAsr(fakeAckNodePool(1));
    const start = vi.fn<FunAsrCompute['start']>(async () => {});
    const compute: FunAsrCompute = {
      start, async status(id) {
        return start.mock.calls.some(([active]) => active === id) ? { state: 'ready', baseUrl: gpu.base, slots: 1 } : { state: 'missing' };
      },
      async release() { return 'released'; },
    };
    const scenario = await setupWorkflow(cpu, ack, { gpuCompute: compute, gpuCallbacks: true, maxComputePods: 1, replicas: 2 });
    const pending: Awaited<ReturnType<typeof scenario.enqueue>>[] = [];
    const enqueue = async () => { const task = await scenario.enqueue(); pending.push(task); return task; };
    async function accepted(provider: typeof cpu, count: number) {
      await vi.waitFor(async () => {
        for (const [index, task] of pending.entries()) await scenario.dispatchIfDue(task.taskId, index % 2);
        expect(provider.accepted).toHaveLength(count);
      }, { timeout: 10_000, interval: 80 });
    }
    const first = await enqueue();
    await accepted(gpu, 1);
    // The existing shared CPU node is available, for example after a document request.
    await ack.setDesiredSize(1);
    // Only the lock owner publishes a snapshot. These test replicas have separate Redis prefixes.
    await vi.waitFor(async () => {
      expect(await Promise.all(scenario.statusCaches.map(cache => cache.read())))
        .toContainEqual(expect.objectContaining({ submissionSlots: 1 }));
    }, { timeout: 6000 });
    const second = await enqueue();
    await accepted(cpu, 1);
    const third = await enqueue();
    await vi.waitFor(async () => {
      await scenario.dispatchIfDue(third.taskId, 1);
      expect((await root.query('SELECT gpu_waiting_at FROM funasr_jobs WHERE task_id=$1', [third.taskId])).rows[0].gpu_waiting_at)
        .toBeInstanceOf(Date);
    });
    expect(cpu.calls.submissions).toHaveLength(1);
    expect(gpu.calls.submissions).toHaveLength(1);
    expect(await gpu.deliver(gpu.accepted[0]!)).toBe(204);
    // Park the first task's post-processing. Its durable callback frees the remote engine.
    await vi.waitFor(async () => {
      await scenario.dispatchIfDue(third.taskId, 1);
      expect(gpu.accepted).toHaveLength(2);
    }, { timeout: 8000, interval: 80 });
    expect((await root.query('SELECT delivery,finished_at FROM funasr_jobs WHERE task_id=$1', [first.taskId])).rows[0])
      .toMatchObject({ delivery: 'callback', finished_at: null });
    expect(await gpu.deliver(gpu.accepted[0]!)).toBe(204);
    await scenario.finish(first);
    expect(gpu.calls.submissions).toHaveLength(2);
    expect(start).toHaveBeenCalledTimes(1);
    expect(await gpu.deliver(gpu.accepted[1]!)).toBe(204);
    await scenario.finish(third);
    expect(await cpu.deliver(cpu.accepted[0]!)).toBe(204);
    await scenario.finish(second);
    await vi.waitFor(async () => {
      expect((await root.query("SELECT id FROM funasr_allocations WHERE state<>'released' AND id=$1", [start.mock.calls[0]![0]])).rowCount).toBe(0);
    }, { timeout: 10_000 });
  }, 45_000);

  it('starts the ACK fallback after ACS shortage and keeps unbound work available to either', async () => {
    const ack = fakeAckNodePool(0);
    const cpu = await fakeCpuFunAsr(ack);
    const gpu = await fakeCpuFunAsr(fakeAckNodePool(1));
    cpu.controls.model = 'not-ready-for-Nano';
    let gpuAvailable = false;
    const started = new Set<string>();
    const compute: FunAsrCompute = {
      async start(id) { started.add(id); },
      async status(id) {
        if (!started.has(id)) return { state: 'missing' };
        return gpuAvailable ? { state: 'ready', baseUrl: gpu.base, slots: 1 } : { state: 'failed' };
      },
      async release() { return 'released'; },
    };
    const scenario = await startWorkflow(cpu, ack, { gpuCompute: compute, gpuCallbacks: true, maxComputePods: 1 });
    const expired = await scenario.enqueue();
    await vi.waitFor(async () => {
      await scenario.dispatchIfDue();
      await scenario.dispatchIfDue(expired.taskId);
      expect(ack.changes).toEqual([1]);
      expect((await root.query('SELECT gpu_waiting_at FROM funasr_jobs WHERE task_id=$1', [expired.taskId])).rows[0].gpu_waiting_at)
        .toBeInstanceOf(Date);
    }, { timeout: 12_000, interval: 100 });
    const queued = (await root.query(`SELECT t.attempt_no,t.state,j.allocation_id,j.ack_pool_key,j.base_url
      FROM tasks t JOIN funasr_jobs j ON j.task_id=t.id WHERE t.id=$1`, [scenario.taskId])).rows[0];
    expect(queued).toMatchObject({ attempt_no: 1, state: 'queued', allocation_id: null, ack_pool_key: null, base_url: null });
    await root.query("UPDATE tasks SET created_at=now()-interval '2 days' WHERE id=$1", [expired.taskId]);
    await scenario.makeDue(expired.taskId);
    await vi.waitFor(async () => {
      await scenario.dispatchIfDue(expired.taskId);
      expect((await root.query('SELECT state,error_code FROM tasks WHERE id=$1', [expired.taskId])).rows[0])
        .toEqual({ state: 'failed', error_code: 'FUNASR_COMPUTE_TIMEOUT' });
    });
    gpuAvailable = true;
    gpu.controls.retryAfterSeconds = 1;
    await root.query("UPDATE funasr_allocations SET gpu_retry_at=NULL WHERE id=ANY($1::uuid[])", [[...started]]);
    await vi.waitFor(async () => {
      await scenario.dispatchIfDue();
      expect(gpu.accepted).toHaveLength(1);
    }, { timeout: 15_000, interval: 100 });
    const [refused, accepted] = gpu.calls.submissions;
    expect(gpu.calls.submissions).toHaveLength(2);
    expect(accepted!.at - refused!.at).toBeGreaterThanOrEqual(1000);
    expect(accepted!.key).toBe(refused!.key);
    expect(cpu.accepted).toHaveLength(0);
    expect(await gpu.deliver(gpu.accepted[0]!)).toBe(204);
    await scenario.finish();
    await vi.waitFor(async () => {
      expect((await root.query("SELECT id FROM funasr_allocations WHERE state<>'released' AND id=ANY($1::uuid[])", [[...started]])).rowCount).toBe(0);
    }, { timeout: 10_000 });
  }, 40_000);

  it('cold-starts ACK CPU when the configured ACS GPU and CPU tiers both fail', async () => {
    const ack = fakeAckNodePool(0);
    const provider = await fakeCpuFunAsr(ack);
    const started = new Set<string>();
    const released = new Set<string>();
    const compute: FunAsrCompute = {
      async start(id) { started.add(id); },
      async status(id) { return started.has(id) ? { state: 'failed' } : { state: 'missing' }; },
      async release(id) { released.add(id); return 'released'; },
    };
    const scenario = await startWorkflow(provider, ack,
      { gpuCompute: compute, gpuCallbacks: true, maxComputePods: 1, acsCpu: true });

    await vi.waitFor(async () => {
      await scenario.dispatchIfDue();
      expect(ack.changes).toEqual([1]);
      expect(provider.accepted).toHaveLength(1);
      expect(await scenario.state()).toBe('waiting_external');
    }, { timeout: 15_000, interval: 100 });
    const { rows: [job] } = await root.query(`SELECT allocation_id,ack_pool_key,gpu_enqueued_at,remote_task_id
      FROM funasr_jobs WHERE task_id=$1`, [scenario.taskId]);
    expect(job).toMatchObject({ allocation_id: null, ack_pool_key: expect.any(String),
      gpu_enqueued_at: expect.any(Date), remote_task_id: provider.accepted[0]!.taskId });
    expect(await provider.deliver(provider.accepted[0]!)).toBe(204);
    await scenario.finish();
    await vi.waitFor(async () => {
      expect(started.size).toBeGreaterThan(0);
      expect(released.size).toBe(started.size);
      const { rows: [allocation] } = await root.query(`SELECT count(*)::int AS count
        FROM funasr_allocations WHERE id=ANY($1::uuid[]) AND state='released' AND gpu_retry_at IS NOT NULL`, [[...started]]);
      expect(allocation.count).toBe(started.size);
    }, { timeout: 10_000 });
  }, 40_000);

  it('releases a lost instance promptly when an uncertain upload has been cancelled', async () => {
    const provider = await fakeCpuFunAsr(fakeAckNodePool(1));
    const started = new Set<string>();
    const lost = new Set<string>();
    const released = new Set<string>();
    const compute: FunAsrCompute = {
      async start(id) { started.add(id); },
      async status(id) {
        if (!started.has(id)) return { state: 'missing' };
        return lost.has(id) ? { state: 'failed' } : { state: 'ready', baseUrl: provider.base, slots: 1, device: 'cpu' };
      },
      async selectedPodGone(id) { return lost.has(id); },
      async selectedEndpointMatches(id) { return !lost.has(id); },
      async release(id) { released.add(id); return 'released'; },
    };
    const scenario = await startWorkflow(provider, undefined,
      { gpuCompute: compute, gpuCallbacks: true, maxComputePods: 1, acsCpu: true, assetIndexing: true });
    provider.controls.loseReceiptOnce = true;
    const read = () => root.query(`SELECT t.state,t.external_state,j.allocation_id,j.deadline_at,j.finished_at
      FROM tasks t JOIN funasr_jobs j ON j.task_id=t.id WHERE t.id=$1`, [scenario.taskId]).then(result => result.rows[0]);
    await vi.waitFor(async () => {
      await scenario.dispatchIfDue();
      expect(await read()).toMatchObject({ state: 'waiting_external', external_state: 'unknown' });
    }, { timeout: 12_000, interval: 80 });
    const { allocation_id: originalId, deadline_at: deadline } = await read();
    const stop = await scenario.api.inject({ method: 'POST', url: '/api/v1/tasks/' + scenario.taskId + '/cancel',
      headers: { ...scenario.headers, 'idempotency-key': randomUUID() }, payload: {} });
    expect(stop.statusCode, stop.body).toBe(200);
    lost.add(originalId);
    provider.restart();
    const next = await scenario.enqueue();
    await vi.waitFor(async () => {
      await scenario.dispatchIfDue();
      await scenario.dispatchIfDue(next.taskId);
      expect(await scenario.state()).toBe('cancelled');
      expect(released.has(originalId)).toBe(true);
      expect(provider.accepted).toHaveLength(2);
    }, { timeout: 18_000, interval: 80 });
    expect((await read()).finished_at.getTime()).toBeLessThan(deadline.getTime());
    expect(await transcriptIndexIntents(scenario.userId)).toEqual([]);
    expect(await provider.deliver(provider.accepted[1]!)).toBe(204);
    await scenario.finish(next);
    await vi.waitFor(() => expect(released.size).toBe(started.size), { timeout: 10_000 });
  }, 45_000);

  it('allocates and releases up to five mixed instances with one database connection', async () => {
    const worker = poolFor({ ...migrateConfig, databaseUrl: database!.url('WORKER')!, poolMax: 1 });
    const endpoints = new Map<string, { baseUrl: string; slots: number; device: 'cuda:0' | 'cpu' }>();
    const released = new Set<string>();
    const compute: FunAsrCompute = {
      async start(id) {
        const index = endpoints.size;
        expect(endpoints.has(id)).toBe(false);
        endpoints.set(id, { baseUrl: 'http://127.0.0.1:' + (9800 + index), slots: index % 2 === 0 ? 2 : 1,
          device: index % 2 === 0 ? 'cpu' : 'cuda:0' });
      },
      async status(id) {
        const endpoint = endpoints.get(id);
        return endpoint ? { state: 'ready', ...endpoint } : { state: 'missing' };
      },
      async release(id) { released.add(id); return 'released'; },
    };
    const pool = new AcsFunAsrPool(worker, compute, { maxPods: 5, idleMs: 1000, waitMs: 600_000, taskTimeoutMs: 1_800_000 });
    const ids = Array.from({ length: 20 }, () => randomUUID());
    const occupied = async () => (await root.query<{ allocation_id: string; tasks: number }>(`SELECT allocation_id,count(*)::int AS tasks
      FROM funasr_jobs WHERE task_id=ANY($1::uuid[]) AND allocation_id IS NOT NULL AND finished_at IS NULL GROUP BY allocation_id`, [ids])).rows;
    try {
      await root.query(`INSERT INTO tasks(id,user_id,kind,queue,state,trace_id,created_at)
        SELECT id,gen_random_uuid(),'content-asset.transcribe','transcription','queued','asr-five-instance-test',now()-interval '130 seconds'
        FROM unnest($1::uuid[]) id`, [ids]);
      await root.query(`INSERT INTO funasr_jobs(task_id,submission_id,asset_id,resource_id,raw_revision_id,gpu_enqueued_at,gpu_waiting_at,gpu_audio_seconds)
        SELECT id,gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),gen_random_uuid(),now()-interval '130 seconds',now(),10800
        FROM unnest($1::uuid[]) id`, [ids]);
      for (let pass = 0; pass < 12; pass++) await pool.collect();
      expect(endpoints.size).toBe(5);
      const before = [...endpoints].map(([allocation_id, { slots }]) => ({ allocation_id, tasks: slots }));
      expect(await occupied()).toEqual(expect.arrayContaining(before));
      const [id, endpoint] = [...endpoints][0]!;
      endpoint.slots = 1;
      await pool.collect();
      expect(await occupied()).toEqual(expect.arrayContaining(before));

      await root.query('UPDATE funasr_jobs SET finished_at=now() WHERE task_id=ANY($1::uuid[]) AND allocation_id=$2', [ids, id]);
      await pool.collect();
      expect((await occupied()).find(row => row.allocation_id === id)?.tasks).toBe(1);

      await root.query('UPDATE funasr_jobs SET finished_at=now() WHERE task_id=ANY($1::uuid[])', [ids]);
      await pool.collect();
      await root.query("UPDATE funasr_allocations SET gpu_idle_since=now()-interval '11 seconds' WHERE id=$1", [id]);
      await pool.collect();
      await pool.collect();
      expect(released).toEqual(new Set([id]));
      await root.query("UPDATE funasr_allocations SET gpu_idle_since=now()-interval '11 seconds' WHERE id=ANY($1::uuid[])", [[...endpoints.keys()]]);
      await pool.collect();
      await pool.collect();
      expect(released).toEqual(new Set(endpoints.keys()));
    } finally {
      await worker.end();
      await root.query("UPDATE tasks SET state='cancelled' WHERE id=ANY($1::uuid[])", [ids]);
    }
  }, 15_000);

  async function gpuWorkflow() {
    const pool = fakeAckNodePool(0);
    const provider = await fakeCpuFunAsr(fakeAckNodePool(1));
    const gone = vi.fn<NonNullable<FunAsrCompute['selectedPodGone']>>().mockResolvedValue(false);
    const started = new Set<string>();
    const compute: FunAsrCompute = { start: async id => { started.add(id); }, status: async () => ({ state: 'ready', baseUrl: provider.base }),
      selectedPodGone: gone, release: async () => 'released' };
    const scenario = await startWorkflow(provider, pool, { gpuCompute: compute, gpuCallbacks: true });
    cleanup.push(() => vi.waitFor(async () => {
      const stillAllocated = await root.query("SELECT id FROM funasr_allocations WHERE id=ANY($1::uuid[]) AND state<>'released'", [[...started]]);
      expect(stillAllocated.rows).toEqual([]);
    }, { timeout:8000 }));
    const job = async () => (await root.query(`SELECT j.*,t.state,t.external_state,t.available_at FROM funasr_jobs j
      JOIN tasks t ON t.id=j.task_id WHERE j.task_id=$1`, [scenario.taskId])).rows[0];
    async function dispatch() {
      await scenario.dispatchClaimed();
    }
    return { scenario, provider, gone, job, dispatch };
  }

  const waitGpuState=<T>(observe:()=>T|Promise<T>)=>vi.waitFor(observe,{timeout:6000,interval:50});

  it('queues a definite GPU 429, pins uncertain replays and grants the execution window at 202', async () => {
    const { scenario, provider, job, dispatch } = await gpuWorkflow();
    provider.controls.retryAfterSeconds = 9;
    await dispatch();
    await waitGpuState(async () => {
      const row = await job();
      expect(row).toMatchObject({ state:'queued', upload_attempts:1, base_url:null, deadline_at:null, external_state:'none' });
      const {rows:[timing]}=await root.query(`SELECT extract(epoch FROM t.available_at-a.finished_at)*1000 AS delay_ms
        FROM tasks t JOIN task_attempts a ON a.task_id=t.id AND a.attempt_no=t.attempt_no WHERE t.id=$1`,[scenario.taskId]);
      expect(Number(timing.delay_ms)).toBeGreaterThanOrEqual(9000);
    });
    provider.controls.loseReceiptOnce = true;
    await dispatch();
    await waitGpuState(async () => expect(await job()).toMatchObject({ state:'waiting_external', external_state:'unknown', upload_attempts:2 }));
    const pinned = await job();
    await scenario.restartWorker('http://127.0.0.1:1');
    provider.controls.retryAfterSeconds = 1;
    await dispatch();
    await waitGpuState(async () => expect(await job()).toMatchObject({ state:'waiting_external', base_url:pinned.base_url,
      submission_id:pinned.submission_id, callback_url:pinned.callback_url, upload_attempts:3, external_state:'unknown' }));
    await root.query("UPDATE funasr_jobs SET deadline_at=now()+interval '20 seconds' WHERE task_id=$1", [scenario.taskId]);
    await dispatch();
    await waitGpuState(async () => {
      const row = await job();
      expect(row.remote_task_id).toBe(provider.accepted[0]!.taskId);
      const {rows:[timing]}=await root.query(`SELECT extract(epoch FROM deadline_at-clock_timestamp())*1000 AS left_ms
        FROM funasr_jobs WHERE task_id=$1`,[scenario.taskId]);
      expect(Number(timing.left_ms)).toBeGreaterThan(60_000);
    });
    expect(provider.accepted).toHaveLength(1);
    expect(new Set(provider.calls.submissions.map(s => s.key))).toEqual(new Set([pinned.submission_id]));
    expect(await provider.deliver(provider.accepted[0]!)).toBe(204);
    await scenario.finish();
  },30_000);

  it('replaces one confirmed lost GPU, fences its callback, and stops after a second loss', async () => {
    const { scenario, provider, gone, job, dispatch } = await gpuWorkflow();
    await dispatch();
    await waitGpuState(async () => expect((await job()).remote_task_id).toEqual(expect.any(String)));
    const original = provider.accepted[0]!;
    const originalJob = await job();
    provider.restart();
    await dispatch();
    await waitGpuState(async () => { provider.verify(); expect((await job()).poll_attempts).toBe(1); });
    expect(await job()).toMatchObject({ submission_id:original.key, gpu_recovered_at:null });
    gone.mockResolvedValue(true);
    await dispatch();
    await waitGpuState(async () => expect(await job()).toMatchObject({ state:'queued', gpu_recovered_at:expect.any(Date), remote_task_id:null }));
    expect(await provider.deliver(original)).toBe(404);
    await scenario.restartWorker();
    await dispatch();
    await waitGpuState(async () => expect((await job()).remote_task_id).toEqual(expect.any(String)));
    expect((await job()).remote_task_id).toBe(provider.accepted[1]!.taskId);
    expect((await job()).allocation_id).not.toBe(originalJob.allocation_id);
    expect(provider.accepted[1]!.key).not.toBe(original.key);
    provider.restart();
    await dispatch();
    await waitGpuState(async () => expect(await job()).toMatchObject({ state:'failed', error_code:'FUNASR_REMOTE_TASK_LOST' }));
    expect(provider.accepted).toHaveLength(2);
  },30_000);

  it('recovers a lost GPU before its first 202 could be recorded and delivers the replacement once', async () => {
    const { scenario, provider, gone, job, dispatch } = await gpuWorkflow();
    provider.controls.loseReceiptOnce = true;
    gone.mockImplementationOnce(async () => { provider.restart(); return true; });
    await dispatch();
    await waitGpuState(async () => expect(await job()).toMatchObject({ state:'queued', gpu_recovered_at:expect.any(Date),
      remote_task_id:null, external_state:'none' }));
    expect(provider.accepted).toHaveLength(1);
    expect(await provider.deliver(provider.accepted[0]!)).toBe(404);
    await dispatch();
    await waitGpuState(async () => expect((await job()).remote_task_id).toEqual(expect.any(String)));
    expect(provider.accepted).toHaveLength(2);
    expect(await provider.deliver(provider.accepted[1]!)).toBe(204);
    await scenario.finish();
  },30_000);

  it('ends GPU admission at the capacity deadline after a definite 429', async () => {
    const { scenario, provider, job, dispatch } = await gpuWorkflow();
    provider.controls.retryAfterSeconds = 120;
    await dispatch();
    await waitGpuState(async () => expect(await job()).toMatchObject({ state:'queued', upload_attempts:1, base_url:null }));
    await root.query("UPDATE tasks SET created_at=now()-interval '2 days' WHERE id=$1", [scenario.taskId]);
    await dispatch();
    await waitGpuState(async () => expect(await job()).toMatchObject({ state:'queued', ack_pool_key:expect.any(String),
      allocation_id:null, deadline_at:null, base_url:null }));
    expect(provider.calls.submissions).toHaveLength(1);
    expect(provider.accepted).toHaveLength(0);
    // Cancel the unused fallback so this fixture leaves no queued work for later pool tests.
    await root.query('UPDATE tasks SET cancel_requested_at=now() WHERE id=$1', [scenario.taskId]);
    await dispatch();
    await waitGpuState(async () => expect((await job()).state).toBe('cancelled'));
  },30_000);

  it('keeps a signed result arriving during GPU loss confirmation', async () => {
    const { scenario, provider, gone, job, dispatch } = await gpuWorkflow();
    await dispatch();
    await waitGpuState(async () => expect((await job()).remote_task_id).toEqual(expect.any(String)));
    const original = provider.accepted[0]!;
    provider.restart();
    gone.mockImplementationOnce(async () => {
      expect(await provider.deliver(original)).toBe(204);
      return true;
    });
    await dispatch();
    await waitGpuState(() => expect(gone).toHaveBeenCalled());
    await scenario.finish();
    expect(await job()).toMatchObject({ gpu_recovered_at:null, submission_id:original.key, event_id:original.eventId });
    expect(provider.accepted).toHaveLength(1);
  },30_000);

  it('pins CPU-only at creation across a policy change and restart, with no GPU request or duplicate upload', async () => {
    const pool = fakeAckNodePool(0);
    const cpu = await fakeCpuFunAsr(pool);
    cpu.controls.model = 'Fun-ASR-Nano-2512';
    const gpu: FunAsrCompute = { start: vi.fn(async () => {}), status: vi.fn<FunAsrCompute['status']>().mockResolvedValue({state:'starting'}),
      release: vi.fn<FunAsrCompute['release']>().mockResolvedValue('released') };
    const scenario = await setupWorkflow(cpu,pool,{gpuCompute:gpu});
    const previous = (await root.query('SELECT "values" FROM runtime_configuration')).rows[0].values;
    const policy = (value: string) => root.query('UPDATE runtime_configuration SET "values"=$1,revision=revision+1',
      [JSON.stringify({...previous,'asr.computePolicy':value})]);
    try {
      await policy('ack-cpu');
      const task = await scenario.enqueue();
      await policy('gpu-first');
      await scenario.restartWorker();
      await scenario.dispatchDue(task.taskId);
      await vi.waitFor(async () => {
        await scenario.dispatchIfDue(task.taskId);
        expect(cpu.accepted).toHaveLength(1);
      }, {timeout:6500});
      expect(gpu.start).not.toHaveBeenCalled();
      expect(gpu.status).not.toHaveBeenCalled();
      expect(cpu.accepted[0]!.key).toBe(task.taskId);
      expect(await cpu.deliver(cpu.accepted[0]!)).toBe(204);
      await scenario.finish(task);
      expect(cpu.calls.submissions).toHaveLength(1);
      await vi.waitFor(async () => expect(await scenario.computeStatus.readGpu()).toMatchObject({
        state:'standby',ackFallback:true,namespace:'funasr-gpu',queued:0,active:0,
      }), {timeout:5000});
    } finally { await root.query('UPDATE runtime_configuration SET "values"=$1,revision=revision+1',[JSON.stringify(previous)]); }
  }, 20000);

  it('queues CPU only after GPU fails and preserves the same task through signed delivery and ACK', async () => {
    const pool = fakeAckNodePool(0);
    const cpu = await fakeCpuFunAsr(pool);
    cpu.controls.model = 'SenseVoiceSmall';
    const gpu: FunAsrCompute = {
      start: vi.fn(async () => {}),
      status: vi.fn<FunAsrCompute['status']>().mockResolvedValue({ state: 'starting' }),
      release: vi.fn<FunAsrCompute['release']>().mockResolvedValue('released'),
    };
    const scenario = await startWorkflow(cpu, pool, { gpuCompute: gpu });
    // This task was queued under GPU-first. Saving CPU-only before first dispatch must not reroute it.
    const previous = (await root.query('SELECT "values" FROM runtime_configuration')).rows[0].values;
    await root.query('UPDATE runtime_configuration SET "values"=$1,revision=revision+1',
      [JSON.stringify({...previous,'asr.computePolicy':'ack-cpu'})]);
    cleanup.push(() => root.query('UPDATE runtime_configuration SET "values"=$1,revision=revision+1',[JSON.stringify(previous)]));
    const job = async () => (await root.query(`SELECT allocation_id, ack_pool_key, base_url, event_id
      FROM funasr_jobs WHERE task_id=$1`, [scenario.taskId])).rows[0];
    await scenario.dispatchClaimed();
    await vi.waitFor(() => expect(gpu.status).toHaveBeenCalled(),{timeout:6000});
    const allocation = (await job()).allocation_id;
    expect(allocation).toEqual(expect.any(String));
    expect((await job()).ack_pool_key).toBeNull();
    await vi.waitFor(async () => expect(await scenario.computeStatus.readGpu()).toMatchObject({
      state:'provisioning',queued:1,active:0,ackFallback:true,
    }), {timeout:5000});
    expect(pool.changes).toEqual([]);
    expect(cpu.calls.submissions).toEqual([]);

    vi.mocked(gpu.status).mockResolvedValue({ state: 'failed' } satisfies FunComputeStatus);
    await scenario.dispatchClaimed();
    await vi.waitFor(async () => expect(await job()).toMatchObject({
      allocation_id: null, ack_pool_key: expect.any(String), base_url: null, event_id: null,
    }),{timeout:6000});
    const gpuAttempts = vi.mocked(gpu.start).mock.calls.length;
    await scenario.restartWorker();
    await scenario.dispatchClaimed();
    await vi.waitFor(async()=>{
      await scenario.dispatchIfDue();
      expect(pool.changes).toEqual([1]);
    },{timeout:6000,interval:50});
    expect(cpu.calls.submissions).toEqual([]);
    cpu.controls.model = 'Fun-ASR-Nano-2512';
    cpu.controls.retryAfterSeconds = 1;
    await vi.waitFor(async () => {
      await scenario.dispatchIfDue();
      expect(cpu.calls.submissions).toHaveLength(1);
      expect(await job()).toMatchObject({ ack_pool_key: expect.any(String), base_url: null, allocation_id: null });
    }, { timeout: 5000 });
    cpu.controls.retryAfterSeconds = 0;
    await scenario.makeDue();
    await vi.waitFor(async () => {
      await scenario.dispatchIfDue();
      expect(cpu.accepted).toHaveLength(1);
      const receipt = await root.query('SELECT remote_task_id FROM funasr_jobs WHERE task_id=$1', [scenario.taskId]);
      expect(receipt.rows[0]?.remote_task_id).toBe(cpu.accepted[0]!.taskId);
    }, { timeout: 5000 });
    expect(await cpu.deliver(cpu.accepted[0]!)).toBe(204);
    await scenario.finish();

    expect(cpu.calls.submissions).toHaveLength(2);
    for (const submission of cpu.calls.submissions) {
      expect(submission).toMatchObject({ key: scenario.taskId, callbackUrl: expect.stringContaining(scenario.callbackOrigin) });
    }
    expect(cpu.accepted).toHaveLength(1);
    expect(cpu.calls.acknowledgments).toHaveLength(1);
    expect(vi.mocked(gpu.start).mock.calls).toHaveLength(gpuAttempts);
    await vi.waitFor(() => expect(gpu.release).toHaveBeenCalledWith(allocation, expect.any(AbortSignal)), { timeout: 6000 });
  }, 30_000);
});

describe('ACK CPU FunASR with isolated PostgreSQL, Redis and fake cloud/provider calls', () => {
  it('expires a durable CPU deadline even when the Worker wall clock is behind PostgreSQL', async () => {
    const pool = fakeAckNodePool(1);
    const provider = await fakeCpuFunAsr(pool);
    const scenario = await startWorkflow(provider, pool, { cap: 1 });
    await vi.waitFor(async () => {
      await scenario.dispatchIfDue();
      expect(await scenario.state()).toBe('waiting_external');
    }, { timeout: 8000 });
    await root.query("UPDATE funasr_jobs SET deadline_at=clock_timestamp()-interval '5 seconds' WHERE task_id=$1", [scenario.taskId]);
    await scenario.makeDue();

    // A persisted deadline is already over. Simulate clock skew only in this
    // Node process, without changing the host/DB clock or the external provider.
    const wallNow = Date.now.bind(Date);
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => wallNow() - 120_000);
    try {
      await scenario.dispatchDue();
      await vi.waitFor(async () => {
        expect((await root.query('SELECT state,error_code FROM tasks WHERE id=$1', [scenario.taskId])).rows[0])
          .toEqual({ state: 'failed', error_code: 'FUNASR_TASK_TIMEOUT' });
      }, { timeout: 4000 });
    } finally { clock.mockRestore(); }
    expect(provider.calls.results).toEqual([{taskId:provider.accepted[0]!.taskId,status:409}]);
  }, 20_000);

  it('bounds CPU waits, preserves a receipt despite an ACK outage and admits the next task', async () => {
    const pool = fakeAckNodePool(1);
    const provider = await fakeCpuFunAsr(pool);
    const scenario = await setupWorkflow(provider, pool, { cap: 1 });
    const accept = async () => {
      const task = await scenario.enqueue();
      await vi.waitFor(async () => {
        await scenario.dispatchIfDue(task.taskId);
        expect(await scenario.state(task.taskId)).toBe('waiting_external');
      }, { timeout: 8000 });
      return task;
    };
    const expire = async (id: string) => {
      await root.query("UPDATE funasr_jobs SET deadline_at=now()-interval '1 second' WHERE task_id=$1", [id]);
      await scenario.makeDue(id);
    };
    const stuck = await accept();
    await expire(stuck.taskId);
    await scenario.dispatchDue(stuck.taskId);
    await vi.waitFor(async () => expect((await root.query('SELECT state,error_code FROM tasks WHERE id=$1', [stuck.taskId])).rows[0])
      .toEqual({ state: 'failed', error_code: 'FUNASR_TASK_TIMEOUT' }), { timeout: 3000 });
    expect(provider.calls.results).toEqual([{ taskId: provider.accepted[0]!.taskId, status: 409 }]);
    const ready = await accept();
    provider.controls.ackAvailable = false;
    expect(await provider.deliver(provider.accepted[1]!)).toBe(204);
    await expire(ready.taskId);
    await scenario.finish(ready);
    expect(provider.calls.acknowledgments).toEqual([provider.accepted[1]!.eventId]);
    provider.controls.ackAvailable = true;
    provider.controls.failTranscription = true;
    const bad = await accept();
    expect(await provider.deliver(provider.accepted[2]!)).toBe(204);
    await vi.waitFor(async () => {
      await scenario.dispatchIfDue(bad.taskId);
      expect(await scenario.state(bad.taskId)).toBe('failed');
    }, { timeout: 5000 });
    expect((await root.query('SELECT error_code FROM tasks WHERE id=$1', [bad.taskId])).rows[0].error_code)
      .toBe('FUNASR_TRANSCRIPTION_FAILED');
    provider.controls.failTranscription = false;
    const next = await accept();
    expect(await provider.deliver(provider.accepted[3]!)).toBe(204);
    await scenario.finish(next);
    expect(provider.calls.submissions).toHaveLength(4);
  }, 40_000);

  it('stops after a second confirmed loss of a CPU task', async () => {
    const pool = fakeAckNodePool(1);
    const provider = await fakeCpuFunAsr(pool);
    const scenario = await startWorkflow(provider, pool);
    for (const state of ['queued', 'failed']) {
      await vi.waitFor(async () => {
        await scenario.dispatchIfDue();
        expect(await scenario.state()).toBe('waiting_external');
      }, { timeout: 8000 });
      provider.restart();
      await scenario.makeDue();
      await scenario.dispatchDue();
      await vi.waitFor(async () => expect(await scenario.state()).toBe(state), { timeout: 3000 });
    }
    expect(provider.accepted).toHaveLength(2);
    expect(provider.calls.results.map(call => call.status)).toEqual([404, 404]);
    expect((await root.query('SELECT error_code FROM tasks WHERE id=$1', [scenario.taskId])).rows[0].error_code)
      .toBe('FUNASR_REMOTE_TASK_LOST');
  }, 30_000);

  it('honors Retry-After, replays a lost 202, and recovers a lost Pod before powering off after ACK', async () => {
    const pool = fakeAckNodePool(0);
    const funasr = await fakeCpuFunAsr(pool);
    funasr.controls.device = 'cuda:0';
    funasr.controls.retryAfterSeconds = 5;
    funasr.controls.loseReceiptOnce = true;
    funasr.controls.ackAvailable = false;
    const scenario = await startWorkflow(funasr, pool);
    const job = async () => (await root.query(`SELECT remote_task_id,resource_id,event_id,finished_at,ack_pool_key
      FROM funasr_jobs WHERE task_id=$1`, [scenario.taskId])).rows[0];
    const advance = async (check: () => Promise<void> | void, timeout = 10_000) => vi.waitFor(async () => {
      funasr.verify();
      await scenario.dispatchIfDue();
      await check();
    }, { timeout, interval: 50 });

    const queued = await scenario.api.inject({ url: `/api/v1/tasks/${scenario.taskId}`, headers: scenario.headers });
    expect(queued.statusCode, queued.body).toBe(200);
    expect(queued.json().data.task).toMatchObject({ taskId: scenario.taskId, state: 'queued' });
    expect(await job()).toMatchObject({ resource_id: scenario.resourceId, remote_task_id: null });
    await advance(async () => {
      expect(pool.changes).toEqual([1]);
      expect(funasr.calls.ready).toBeGreaterThan(0);
      expect(await scenario.computeStatus.read()).toMatchObject({ state: 'warming_up', queued: 1, nodes: { actual: 1, desired: 1 } });
      const deferred = await root.query('SELECT state,attempt_no FROM tasks WHERE id=$1', [scenario.taskId]);
      expect(deferred.rows[0]).toMatchObject({ state: 'queued', attempt_no: expect.any(Number) });
      expect(deferred.rows[0]?.attempt_no).toBeGreaterThan(0);
      const {rows:[timing]}=await root.query(`SELECT extract(epoch FROM t.available_at-a.finished_at)*1000 AS delay_ms,
        t.resume_count=t.attempt_no AS uncharged
        FROM tasks t JOIN task_attempts a ON a.task_id=t.id AND a.attempt_no=t.attempt_no WHERE t.id=$1`,[scenario.taskId]);
      expect(Number(timing.delay_ms)).toBe(1000);
      expect(timing.uncharged).toBe(true);
    });
    expect(funasr.calls.submissions).toEqual([]);
    funasr.controls.device = 'cpu';
    await advance(async () => {
      expect(funasr.calls.submissions).toHaveLength(1);
      const waiting = await root.query<{ available_at: Date; state: string }>('SELECT available_at,state FROM tasks WHERE id=$1', [scenario.taskId]);
      expect(waiting.rows[0]?.state).toBe('queued');
      const {rows:[timing]}=await root.query(`SELECT extract(epoch FROM t.available_at-a.finished_at)*1000 AS delay_ms
        FROM tasks t JOIN task_attempts a ON a.task_id=t.id AND a.attempt_no=t.attempt_no WHERE t.id=$1`,[scenario.taskId]);
      expect(Number(timing.delay_ms)).toBeGreaterThanOrEqual(5000);
    });
    expect(await job()).toMatchObject({ remote_task_id: null, finished_at: null, ack_pool_key: null });
    await scenario.makeDue();
    await advance(async () => {
      expect(funasr.accepted).toHaveLength(1);
      expect(funasr.calls.receipts).toEqual([]);
      expect(await scenario.state()).toBe('waiting_external');
      expect(await job()).toMatchObject({ remote_task_id: null });
    });
    const lost = funasr.accepted[0]!;
    const changedOrigin = scenario.callbackOrigin.replace('127.0.0.1', 'localhost');
    await scenario.restartWorker(changedOrigin);
    await scenario.makeDue();
    await advance(async () => {
      expect(funasr.accepted).toHaveLength(1);
      expect(funasr.calls.receipts).toEqual([lost.taskId]);
      expect(await job()).toMatchObject({ remote_task_id: lost.taskId });
    });
    expect(funasr.calls.submissions.map(({ key, callbackUrl }) => ({ key, callbackUrl }))).toEqual(
      Array.from({ length: 3 }, () => ({ key: scenario.taskId, callbackUrl: lost.callbackUrl })));

    funasr.restart();
    funasr.controls.proxyMissing = true;
    await scenario.makeDue();
    await advance(async () => {
      expect(funasr.calls.results).toContainEqual({ taskId: lost.taskId, status: 404 });
      expect(await scenario.state()).toBe('waiting_external');
      expect(await job()).toMatchObject({ remote_task_id: lost.taskId, event_id: null });
    });
    expect(funasr.calls.submissions).toHaveLength(3);
    funasr.controls.proxyMissing = false;
    await scenario.makeDue();
    await advance(async () => {
      expect(funasr.accepted).toHaveLength(2);
      expect(await job()).toMatchObject({ remote_task_id: funasr.accepted[1]!.taskId });
    }, 16_000);
    const replacement = funasr.accepted[1]!;
    expect(replacement.key).toBe(scenario.taskId);
    expect(replacement.callbackUrl).not.toBe(lost.callbackUrl);
    expect([404, 409]).toContain(await funasr.deliver(lost));
    expect(await job()).toMatchObject({ remote_task_id: replacement.taskId, event_id: null });

    funasr.controls.resultAvailable = true;
    await scenario.makeDue();
    await advance(async () => {
      expect(funasr.calls.acknowledgments).toEqual([replacement.eventId]);
      expect(await scenario.state()).toBe('waiting_external');
    });
    expect(await job()).toMatchObject({ event_id: replacement.eventId, finished_at: null });
    expect(pool.changes).toEqual([1]);
    funasr.controls.ackAvailable = true;
    await scenario.makeDue();
    await advance(async () => expect(await scenario.state()).toBe('succeeded'), 16_000);
    await scenario.finish();
    await vi.waitFor(() => expect(pool.changes).toEqual([1, 0]), { timeout: 6000 });
    await vi.waitFor(async () => {
      expect(await scenario.computeStatus.read()).toMatchObject({ state: 'standby', queued: 0, active: 0, nodes: { actual: 0, desired: 0 } });
    }, { timeout: 6000 });
    expect(funasr.calls.acknowledgments.every(eventId => eventId === replacement.eventId)).toBe(true);
  }, 60_000);

  it('shares the advertised capacity across two workers and cancels idle on the next task', async () => {
    const pool = fakeAckNodePool(1);
    const funasr = await fakeCpuFunAsr(pool);
    funasr.controls.capacity = 2;
    const scenario = await startWorkflow(funasr, pool, { replicas: 2, idleMs: 6000 });
    const second = await scenario.enqueue();
    const third = await scenario.enqueue();
    await vi.waitFor(async () => {
      funasr.verify();
      await scenario.dispatchIfDue();
      await scenario.dispatchIfDue(second.taskId, 1);
      expect(funasr.accepted.map(task => task.key).sort()).toEqual([scenario.taskId, second.taskId].sort());
      const mapped = await root.query('SELECT count(*)::int AS count FROM funasr_jobs WHERE task_id=ANY($1::uuid[]) AND remote_task_id IS NOT NULL',
        [[scenario.taskId, second.taskId]]);
      expect(mapped.rows[0]?.count).toBe(2);
    }, { timeout: 8000 });
    const owners = await root.query('SELECT count(DISTINCT owner)::int AS count FROM task_attempts WHERE task_id=ANY($1::uuid[])',
      [[scenario.taskId, second.taskId]]);
    expect(owners.rows[0]?.count).toBe(2);
    await vi.waitFor(async () => {
      await scenario.dispatchIfDue(third.taskId, 1);
      const deferred = await root.query('SELECT state,attempt_no FROM tasks WHERE id=$1', [third.taskId]);
      expect(deferred.rows[0]?.state).toBe('queued');
      expect(deferred.rows[0]?.attempt_no).toBeGreaterThan(0);
    }, { timeout: 8000 });
    expect(funasr.calls.submissions).toHaveLength(2);

    const first = funasr.accepted.find(task => task.key === scenario.taskId)!;
    expect(await funasr.deliver(first)).toBe(204);
    expect((await root.query('SELECT event_id FROM funasr_jobs WHERE task_id=$1', [scenario.taskId])).rows).toEqual([{ event_id: first.eventId }]);
    // Explicit operator replay verifies idempotence. The provider itself sends once.
    expect(await funasr.deliver(first)).toBe(204);
    const queriesAfterCallback = funasr.calls.results.filter(call => call.taskId === first.taskId).length;
    await scenario.finish();
    expect(funasr.calls.results.filter(call => call.taskId === first.taskId)).toHaveLength(queriesAfterCallback);
    funasr.controls.resultAvailable = true;
    await scenario.finish(second);
    await scenario.finish(third);

    const idleSince = async () => (await root.query(`SELECT p.idle_since FROM funasr_ack_node_pools p
      JOIN funasr_jobs j ON j.ack_pool_key=p.pool_key WHERE j.task_id=$1`, [scenario.taskId])).rows[0]?.idle_since;
    await vi.waitFor(async () => expect(await idleSince()).toBeInstanceOf(Date), { timeout: 6000 });
    const wake = await scenario.enqueue();
    await vi.waitFor(async () => {
      await scenario.dispatchIfDue(wake.taskId, 1);
      expect(funasr.accepted.some(task => task.key === wake.taskId)).toBe(true);
      expect(await idleSince()).toBeNull();
    }, { timeout: 3500 });
    expect(pool.changes).toEqual([]);
    await scenario.finish(wake);
  }, 35_000);

  it('admits queued tasks as the same CPU Pod reports progressively loaded workers', async () => {
    const pool = fakeAckNodePool(0);
    const funasr = await fakeCpuFunAsr(pool);
    const scenario = await startWorkflow(funasr, pool, { replicas: 2 });
    const queued = [await scenario.enqueue(), await scenario.enqueue()];

    await vi.waitFor(async () => {
      funasr.verify();
      await scenario.dispatchIfDue();
      expect(await scenario.state()).toBe('waiting_external');
    }, { timeout: 8000 });
    for (const { taskId } of queued) {
      await vi.waitFor(async () => {
        await scenario.dispatchIfDue(taskId, 1);
        const deferred = await root.query('SELECT state,attempt_no FROM tasks WHERE id=$1', [taskId]);
        expect(deferred.rows[0]?.state).toBe('queued');
        expect(deferred.rows[0]?.attempt_no).toBeGreaterThan(0);
      }, { timeout: 8000 });
    }

    const expected = [scenario.taskId];
    const submissionKeys = () => funasr.calls.submissions.map(({ key }) => key);
    expect(submissionKeys()).toEqual(expected);
    for (const { taskId } of queued) {
      expected.push(taskId);
      funasr.controls.capacity = expected.length;
      await vi.waitFor(async () => {
        funasr.verify();
        await scenario.dispatchIfDue(taskId, 1);
        expect(await scenario.state(taskId)).toBe('waiting_external');
        expect(submissionKeys()).toEqual(expected);
      }, { timeout: 8000 });
    }
    expect(funasr.calls.acknowledgments).toEqual([]);
    expect(pool.changes).toEqual([1]);
  }, 35_000);

  it('falls back to polling for one-shot early and failed callbacks and preserves the configured cap', async () => {
    const pool = fakeAckNodePool(1);
    const funasr = await fakeCpuFunAsr(pool);
    funasr.controls.capacity = 2;
    funasr.controls.callbackBeforeReceipt = true;
    const scenario = await startWorkflow(funasr, pool, { cap: 1, assetIndexing: true });
    const second = await scenario.enqueue();
    await vi.waitFor(async () => {
      funasr.verify();
      await scenario.dispatchIfDue();
      expect(funasr.accepted).toHaveLength(1);
      expect(funasr.calls.earlyCallbacks).toEqual([409]);
      const mapped = await root.query('SELECT remote_task_id,event_id FROM funasr_jobs WHERE task_id=$1', [scenario.taskId]);
      expect(mapped.rows).toEqual([{ remote_task_id: funasr.accepted[0]!.taskId, event_id: null }]);
    }, { timeout: 8000 });
    await vi.waitFor(async () => {
      await scenario.dispatchIfDue(second.taskId);
      const deferred = await root.query('SELECT state,attempt_no FROM tasks WHERE id=$1', [second.taskId]);
      expect(deferred.rows[0]?.state).toBe('queued');
      expect(deferred.rows[0]?.attempt_no).toBeGreaterThan(0);
    }, { timeout: 8000 });
    expect(funasr.calls.submissions).toHaveLength(1);
    const first = funasr.accepted[0]!;
    expect(funasr.calls.results).toEqual([]);
    funasr.controls.resultAvailable = true;
    await scenario.finish();
    expect(funasr.calls.results).toContainEqual({ taskId: first.taskId, status: 200 });
    expect(funasr.calls.acknowledgments).toEqual([first.eventId]);

    funasr.controls.failTranscription = true;
    funasr.controls.resultAvailable = false;
    await vi.waitFor(async () => {
      await scenario.dispatchIfDue(second.taskId);
      expect(funasr.accepted).toHaveLength(2);
      expect(await scenario.state(second.taskId)).toBe('waiting_external');
    }, { timeout: 8000 });
    const failed = funasr.accepted[1]!;
    expect(await deliverCallback(failed.callbackUrl, failed.eventId, failed.result, false)).toBe(401);
    expect((await root.query('SELECT event_id FROM funasr_jobs WHERE task_id=$1', [second.taskId])).rows).toEqual([{ event_id: null }]);
    await scenario.makeDue(second.taskId);
    await vi.waitFor(async () => {
      await scenario.dispatchIfDue(second.taskId);
      expect(funasr.calls.results).toContainEqual({ taskId: failed.taskId, status: 409 });
      expect(await scenario.state(second.taskId)).toBe('waiting_external');
    }, { timeout: 5000 });
    funasr.controls.resultAvailable = true;
    await scenario.makeDue(second.taskId);
    await vi.waitFor(async () => {
      funasr.verify();
      await scenario.dispatchIfDue(second.taskId);
      expect(await scenario.state(second.taskId)).toBe('failed');
    }, { timeout: 6000 });
    expect(funasr.calls.acknowledgments).toEqual([first.eventId, failed.eventId]);
    expect(await transcriptIndexIntents(second.userId)).toEqual([]);
    expect((await root.query('SELECT event_id,error_code,delivery FROM funasr_jobs WHERE task_id=$1', [second.taskId])).rows).toEqual([
      { event_id: failed.eventId, error_code: 'FUNASR_TRANSCRIPTION_FAILED', delivery: 'poll' },
    ]);
  }, 35_000);

  it('retains the original resource and flags a consumed remote result that has no local receipt', async () => {
    const pool = fakeAckNodePool(1);
    const funasr = await fakeCpuFunAsr(pool);
    funasr.controls.resultConsumed = true;
    const scenario = await startWorkflow(funasr, pool);
    await vi.waitFor(async () => {
      funasr.verify();
      await scenario.dispatchIfDue();
      expect(await scenario.state()).toBe('failed');
    }, { timeout: 7000 });
    const [remote] = funasr.accepted;
    expect(funasr.calls.results).toEqual([{ taskId: remote!.taskId, status: 410 }]);
    expect(funasr.calls.acknowledgments).toEqual([]);
    expect(funasr.calls.submissions).toHaveLength(1);
    const job = await root.query('SELECT resource_id,remote_task_id,event_id,error_code FROM funasr_jobs WHERE task_id=$1', [scenario.taskId]);
    expect(job.rows).toEqual([{ resource_id: scenario.resourceId, remote_task_id: remote!.taskId, event_id: null,
      error_code: 'FUNASR_DELIVERY_RECONCILIATION_REQUIRED' }]);
  }, 15_000);
});
