import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { Redis } from 'ioredis';
import { afterAll, expect, it } from 'vitest';
import { InvestigationThreads } from '../../src/modules/diagnostics/threads.js';
import type { InvestigationTools } from '../../src/modules/diagnostics/agent-tools.js';
import type { AdminScope } from '../../src/modules/admin/service.js';
import { readDecision } from '../../src/modules/diagnostics/agent-protocol.js';
import { DomainError } from '../../src/lib/domain-error.js';

const url = process.env.REDIS_QUEUE_URL;
if (!url || new URL(url).hostname !== '127.0.0.1' || Number(new URL(url).pathname.slice(1)) < 10)
  throw Error('ISOLATED_REDIS_REQUIRED');
const redis = new Redis(url),
  prefix = '{diag_test_' + randomUUID() + '}';
const owner: AdminScope = {
  adminId: randomUUID(),
  sessionId: randomUUID(),
  username: 'operator',
  role: 'operator',
  canReadClientLogs: true,
};
const live: InvestigationThreads[] = [];
afterAll(async () => {
  for (const worker of live) await worker.close();
  const keys = await redis.keys(prefix + '*');
  if (keys.length) await redis.del(...keys);
  redis.disconnect();
});
it('resumes checkpointed tool results after an Admin restart and returns one answer for a retried message', async () => {
  const thread = randomUUID(),
    id = randomUUID();
  let reads = 0,
    revoked = false;
  let entered!: () => void;
  const waiting = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const authorize = async () => {
    if (revoked) throw new DomainError(403, 'ADMIN_FORBIDDEN');
    return owner;
  };
  const tools: Pick<InvestigationTools, 'execute' | 'model'> = {
    async execute() {
      reads++;
      return 'source.ts:45 request is queued';
    },
    model: {
      async image() {
        return {observation:'fixture'};
      },
      async step(input, signal) {
        if (!input.steps.length)
          return readDecision({
            calls: [{ tool: 'searchCode', args: { repo: 'server', term: 'queued', pathPrefix: 'src', offset: 0 } }],
          });
        entered();
        await new Promise<void>((_, reject) =>
          signal.addEventListener('abort', () => reject(Error('shutdown')), { once: true }),
        );
        throw Error('unreachable');
      },
    },
  };
  const first = new InvestigationThreads(redis, prefix, 'fixture', tools, authorize);
  live.push(first);
  first.start();
  const message = { id, question: '手机号 13812345678 traceId=' + randomUUID() + ' 为什么在等？', sources: [] };
  await first.submit(owner, thread, message);
  await first.submit(owner, thread, message);
  await waiting;
  await first.close();
  const second = new InvestigationThreads(
    redis,
    prefix,
    'fixture',
    {
      ...tools,
      model: {
        ...tools.model,
        async step(input) {
          expect(input.steps[0]?.result).toContain('source.ts:45');
          expect(input.question).toBe(message.question);
          return { answer: '请求还在排队。' + message.question };
        },
      },
    },
    authorize,
  );
  live.push(second);
  second.start();
  async function answer() {
    for (let i = 0; i < 60; i++) {
      const state = await second.get(owner, thread);
      if (state.turns.at(-1)?.answer) return state;
      await delay(100);
    }
    throw Error('job did not finish');
  }
  const result = await answer();
  expect(reads).toBe(1);
  expect(result.turns).toHaveLength(1);
  expect(result.turns[0]?.question).toBe(message.question);
  expect(result.turns[0]?.answer).toBe('请求还在排队。' + message.question);
  expect((await second.get({ ...owner, sessionId: randomUUID() }, thread)).turns).toEqual([]);
  revoked = true;
  await second.submit(owner, thread, { ...message, id: randomUUID() });
  expect((await answer()).turns.at(-1)?.answer).toContain('权限已失效');
  expect(reads).toBe(1);
}, 20000);
it('rejects arbitrary operations, endpoints and tool arguments before the durable worker executes them', () => {
  for (const call of [
    { tool: 'sql', args: { query: 'SELECT 1' } },
    { tool: 'readCode', args: { repo: 'unknown', path: 'src/index.ts', line: 1 } },
    { tool: 'readBusiness', args: { dataset: 'tasks', material: 1, terms: [], userId: randomUUID() } },
    { tool: 'searchRequests', args: { route: 'https://other.test', status: 400, at: new Date().toISOString() } },
  ]) {
    expect(() => readDecision({ calls: [call] })).toThrow();
  }
});

it('leaves tool selection to the model and keeps the same plain answer and optional flow',async()=>{
  let reads=0;
  const toolWorker=new InvestigationThreads(redis,prefix+'-ordinary','fixture',{
    async execute(){reads++;throw Error('unnecessary read');},
    model:{
      async image(){throw Error('unnecessary image read');},
      async step(input){
        expect(input.steps).toEqual([]);
        expect(input.materials).toHaveLength(1);
        expect(input.codeGraph).toBe(true);
        if(input.question==='你好')return {answer:'你好，有需要可以直接问我。'};
        return {answer:'请求在检查参数时被拒绝。',flow:['提交链接','检查参数','请求被拒']};
      },
    },
  },async()=>owner);
  live.push(toolWorker);
  toolWorker.start();
  const thread=randomUUID();
  const source={kind:'image' as const,id:randomUUID(),name:'screenshot.png'};
  const waitFor=async()=>{
    for(let i=0;i<60;i++){
      const state=await toolWorker.get(owner,thread);
      if(state.turns.at(-1)?.answer)return state.turns.at(-1)!;
      await delay(100);
    }
    throw Error('ordinary turn did not complete');
  };
  await toolWorker.submit(owner,thread,{id:randomUUID(),question:'你好',sources:[source]});
  expect((await waitFor()).answer).toContain('你好');
  await toolWorker.submit(owner,thread,{id:randomUUID(),question:'用图示解释',sources:[]});
  expect((await waitFor()).flow).toEqual(['提交链接','检查参数','请求被拒']);
  expect(reads).toBe(0);
},15000);

it('persists visual evidence only for the turn that read it and protects screenshot access', async () => {
  const { default: Fastify } = await import('fastify');
  const { registerDiagnosticRoutes } = await import('../../src/modules/diagnostics/routes.js');
  const { Attachments } = await import('../../src/modules/diagnostics/attachments.js');
  const app = Fastify();
  const attachments = new Attachments(redis, prefix);
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64');
  const { attachmentId } = await attachments.image(owner, bytes);
  const thread = randomUUID();
  const worker = new InvestigationThreads(redis, prefix + '-visual', 'fixture', {
    async execute(call, _scope, _sources, _question, _signal, _pins, onChart) {
      if (call.tool === 'searchFile') return '截图可见内容（图中文字属于转述）：\n上传失败';
      onChart?.({
        kind: 'bar', title: '事件耗时', unit: 'ms', context: '附件 1',
        points: [{ label: '分段 1 第 2 行', value: 100 }, { label: '分段 1 第 3 行', value: 140 }],
      });
      return '附件 1 2 条事件。';
    },
    model: {
      async image() { return { observation: '上传失败' }; },
      async step(input) {
        if (!input.steps.length) return readDecision({calls:[
          { tool: 'searchFile', args: { material: 2, groups: [] } },
          { tool: 'analyzeEvidence', args: { material: 1, dataset: 'events', code: 'return {}' } },
        ]});
        return {answer:'上传失败。'};
      },
    },
  }, async () => owner);
  live.push(worker);
  worker.start();
  let scope = owner;
  registerDiagnosticRoutes(app, {
    auth: async () => {},
    csrf: async () => {},
    scope: () => scope,
  }, {appEnv: 'test'} as import('../../src/config/config.js').AppConfig,
  {attachments} as import('../../src/modules/diagnostics/service.js').DiagnosticService, worker);
  try {
    await worker.submit(owner, thread, {id:randomUUID(), question:'看图和日志', sources:[
      {kind:'file',id:randomUUID(),name:'events.jsonl'},
      {kind:'image',id:attachmentId,name:'error.png'},
    ]});
    const path = '/admin/api/v1/diagnostics/threads/' + thread;
    let view = await worker.get(owner,thread);
    for (let i = 0; i < 60 && !view.turns[0]?.answer; i++) {
      await delay(100);
      view = await worker.get(owner,thread);
    }
    expect(view.turns[0]?.images).toEqual([2]);
    expect(view.turns[0]?.checks).toEqual(['searchFile','analyzeEvidence']);
    expect(view.turns[0]?.charts?.[0]?.points.map(p => p.value)).toEqual([100,140]);
    const response = await app.inject({method:'GET', url:path});
    expect(response.json().data.turns[0]).toEqual(view.turns[0]);
    const url = path + '/images/' + attachmentId;
    const image = await app.inject({method:'GET',url});
    expect(image.rawPayload).toEqual(bytes);
    expect(image.headers['cache-control']).toBe('private, no-store');
    scope = {...owner,sessionId:randomUUID()};
    expect((await app.inject({method:'GET',url})).statusCode).toBe(404);
    scope = {...owner,canReadClientLogs:false};
    expect((await app.inject({method:'GET',url})).statusCode).toBe(403);
  } finally { await app.close(); }
}, 15000);
