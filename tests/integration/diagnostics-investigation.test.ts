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
  const message = { id, question: '它为什么在等？', sources: [] };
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
          return { answer: '请求还在排队。' };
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
  expect(result.turns[0]?.answer).toBe('请求还在排队。');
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
