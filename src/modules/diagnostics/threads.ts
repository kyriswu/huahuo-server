import { createHmac, randomUUID } from 'node:crypto';
import type { Redis } from 'ioredis';
import type { InvestigationSource, SendMessage, ThreadView } from '../../contracts/investigation.js';
import { DomainError } from '../../lib/domain-error.js';
import type { AdminScope } from '../admin/service.js';
import { retention } from './attachments.js';
import type { InvestigationTools } from './agent-tools.js';
import type { ReadCall, StepRecord } from './agent-protocol.js';
import { conversationUrls, redact, redactConversation } from './log-text.js';
import type { CodePins } from './code-index.js';
import { addChart } from './charts.js';

type Owner = Pick<AdminScope, 'adminId' | 'sessionId'>;
interface Job {
  id: string;
  started: number;
  draft?: string;
  calls: ReadCall[];
  steps: StepRecord[];
  failures: number;
  rounds: number;
  codePins?: CodePins;
  charts?: NonNullable<ThreadView['turns'][number]['charts']>;
  images?: number[];
}
interface Thread extends ThreadView {
  owner: Owner;
  revision: string;
  receipts?: { id: string; steps: StepRecord[] }[];
  job?: Job;
}
const progress: Record<ReadCall['tool'], string> = {
  searchFile: '正在读附件…',
  analyzeEvidence: '正在核对事件和计算结果…',
  searchCode: '正在查代码…',
  readCode: '正在读代码…',
  exploreCode: '正在核对代码关系…',
  onlineSearch: '正在搜索公开资料…',
  urlFetch: '正在读取网页…',
  readBusiness: '正在核对测试库…',
  queryMetadata: '正在查测试库…',
  readServiceLogs: '正在查服务日志…',
  readRuntime: '正在核对监控和运行记录…',
  searchRequests: '正在查服务日志…',
};
const cas = [
  "if (redis.call('GET',KEYS[1]) or '')~=ARGV[1] then return 0 end",
  "if ARGV[4]=='1' and redis.call('ZCARD',KEYS[2])>=40 and not redis.call('ZSCORE',KEYS[2],KEYS[1]) then return -1 end",
  "redis.call('SET',KEYS[1],ARGV[2],'EX',ARGV[3])",
  "if ARGV[4]=='1' then redis.call('ZADD',KEYS[2],ARGV[5],KEYS[1]) else redis.call('ZREM',KEYS[2],KEYS[1]) end",
  'return 1',
].join('\n');
const claim = [
  "local list=redis.call('ZRANGEBYSCORE',KEYS[1],'-inf',ARGV[1],'LIMIT',0,1)",
  'if #list==0 then return false end',
  "redis.call('ZADD',KEYS[1],ARGV[2],list[1]); return list[1]",
].join('\n');
const view = (t: Thread): ThreadView => ({ sources: t.sources, turns: t.turns });
const canRead = (s: AdminScope) => s.role === 'superadmin' || s.canReadClientLogs === true;
export class InvestigationThreads {
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private readonly closed = new AbortController();
  private readonly due: string;
  constructor(
    private readonly redis: Redis,
    private readonly prefix: string,
    private readonly secret: string,
    private readonly tools: Pick<InvestigationTools, 'execute' | 'model' | 'runtime'>,
    private readonly authorize: (owner: Owner) => Promise<AdminScope>,
  ) {
    this.due = prefix + ':due';
  }
  private key(scope: Owner, id: string) {
    return (
      this.prefix +
      ':thread:' +
      createHmac('sha256', this.secret).update([scope.adminId, scope.sessionId, id].join('/')).digest('hex')
    );
  }
  private state(raw: string | null, scope: Owner): Thread {
    return raw
      ? JSON.parse(raw)
      : { owner: { adminId: scope.adminId, sessionId: scope.sessionId }, revision: '', sources: [], turns: [] };
  }
  private async save(key: string, raw: string | null, state: Thread, delay = 0) {
    state.revision = randomUUID();
    const result = await this.redis.eval(
      cas,
      2,
      key,
      this.due,
      raw ?? '',
      JSON.stringify(state),
      retention,
      state.job ? '1' : '0',
      Date.now() + delay,
    );
    if (result === -1) throw new DomainError(429, 'DIAGNOSTICS_BUSY');
    return result === 1;
  }
  async get(scope: AdminScope, id: string) {
    return view(this.state(await this.redis.get(this.key(scope, id)), scope));
  }
  async completedTurn(scope: AdminScope, id: string, turnId: string) {
    const state = this.state(await this.redis.get(this.key(scope, id)), scope);
    const turn = state.turns.find(t => t.id === turnId);
    if (!turn?.answer || turn.progress) throw new DomainError(409, 'DIAGNOSTICS_TURN_UNAVAILABLE');
    const tools = state.receipts?.find(receipt => receipt.id === turnId)?.steps.map(step => step.tool) ?? [];
    return { turn, tools };
  }
  private async edit(scope: AdminScope, id: string, change: (current: Thread) => boolean) {
    const key = this.key(scope, id);
    for (let i = 0; i < 5; i++) {
      const raw = await this.redis.get(key),
        state = this.state(raw, scope);
      if (!change(state) || (await this.save(key, raw, state))) return view(state);
    }
    throw new DomainError(429, 'DIAGNOSTICS_BUSY');
  }
  addSource(scope: AdminScope, id: string, source: InvestigationSource) {
    return this.edit(scope, id, (state) => {
      if (state.sources.some((s) => s.id === source.id && s.kind === source.kind)) return false;
      if (state.job) throw new DomainError(409, 'DIAGNOSTICS_RUNNING');
      if (state.sources.length >= 12) throw new DomainError(413, 'DIAGNOSTICS_THREAD_LIMIT');
      state.sources.push({ ...source, name: redact(source.name).slice(0, 128) || '附件' });
      return true;
    });
  }
  submit(scope: AdminScope, id: string, input: SendMessage) {
    return this.edit(scope, id, (state) => {
      if (state.turns.some((t) => t.id === input.id)) return false;
      if (state.job) throw new DomainError(409, 'DIAGNOSTICS_RUNNING');
      for (const s of input.sources)
        if (!state.sources.some((t) => t.id === s.id && t.kind === s.kind))
          state.sources.push({ ...s, name: redact(s.name).slice(0, 128) || '附件' });
      if (state.sources.length > 12) throw new DomainError(413, 'DIAGNOSTICS_THREAD_LIMIT');
      state.turns = state.turns.slice(-47);
      state.turns.push({
        id: input.id,
        question: redactConversation(input.question) || '[已隐藏]',
        progress: '正在思考…',
      });
      state.job = { id: input.id, started: Date.now(), rounds: 0, steps: [], calls: [], failures: 0 };
      return true;
    });
  }
  stop(scope: AdminScope, id: string, run: string) {
    return this.edit(scope, id, (state) => {
      if (state.job?.id !== run) return false;
      const t = state.turns.at(-1)!;
      t.answer = '已停止。';
      delete t.progress;
      delete state.job;
      return true;
    });
  }
  start() {
    const tick = () => {
      if (!this.running && !this.closed.signal.aborted)
        this.running = this.drain()
          .catch(() => {})
          .finally(() => {
            this.running = undefined;
          });
    };
    this.timer = setInterval(tick, 1000);
    this.timer.unref();
    tick();
  }
  async close() {
    this.closed.abort();
    clearInterval(this.timer);
    await this.running;
  }
  private release(key: string, raw: string) {
    return this.redis.eval(
      "if redis.call('GET',KEYS[1])==ARGV[1] then redis.call('ZADD',KEYS[2],ARGV[2],KEYS[1]) end",
      2,
      key,
      this.due,
      raw,
      Date.now(),
    );
  }
  private async drain() {
    while (!this.closed.signal.aborted) {
      const now = Date.now();
      const key = await this.redis.eval(claim, 1, this.due, now, now + 80_000);
      if (typeof key !== 'string') return;
      const raw = await this.redis.get(key);
      if (!raw) {
        await this.redis.zrem(this.due, key);
        continue;
      }
      const state = JSON.parse(raw) as Thread;
      if (!state.job) continue;
      const job = state.job,
        turn = state.turns.at(-1)!;
      const signal = AbortSignal.any([this.closed.signal, AbortSignal.timeout(68_000)]);
      let delay = 0;
      const finish = (answer: string, flow?: string[]) => {
        state.receipts = [...(state.receipts ?? []).slice(-2), { id: turn.id, steps: job.steps }];
        const allowedUrls = new Set([
          ...state.turns.flatMap(t => conversationUrls(t.question + '\n' + (t.answer ?? ''))),
          ...job.steps.filter(s => s.tool === 'onlineSearch' || s.tool === 'urlFetch').flatMap(s => conversationUrls(s.result)),
        ]);
        turn.answer = answer.split('\n').map(line => redactConversation(line,allowedUrls)).join('\n').trim() || '查不到。';
        const steps=flow?.map(step=>redact(step).slice(0,80)).filter(Boolean);
        if(steps&&steps.length>=2)turn.flow=steps;
        if (job.steps.length && !signal.aborted) {
          const checks = [...new Set(job.steps.map(step => step.tool))];
          turn.checks = checks;
          if (job.images?.length) turn.images = job.images;
          if (job.charts?.length) turn.charts = job.charts;
        }
        delete turn.progress;
        delete state.job;
      };
      try {
        const scope = await this.authorize(state.owner);
        if (!canRead(scope) || scope.sessionId !== state.owner.sessionId || scope.adminId !== state.owner.adminId)
          throw new DomainError(403, 'ADMIN_FORBIDDEN');
        const next = job.calls[0];
        if (next) {
          const input = JSON.stringify(next.args);
          const previous = job.steps.find((s) => s.tool === next.tool && s.input === input);
          let result = previous?.result;
          if (!result) {
            try {
              result = (await this.tools.execute(next, scope, state.sources, turn.question, signal, job.codePins ??= {},
                chart => addChart(job.charts ??= [], chart))).slice(0, 5100);
            } catch (error) {
              signal.throwIfAborted();
              if (error instanceof DomainError && [401, 403].includes(error.statusCode)) throw error;
              result =
                error instanceof DomainError && error.code === 'DIAGNOSTICS_DATABASE_NOT_READ_ONLY'
                  ? '只读校验未通过，未读取业务数据。'
                  : error instanceof DomainError && error.code === 'DIAGNOSTICS_ATTACHMENT_EXPIRED'
                    ? '该附件已过期。'
                    : error instanceof Error && error.message === 'CODE_PREVIOUS_UNAVAILABLE'
                      ? '该仓库此前的源码快照暂不可读。'
                    : progress[next.tool].replace('正在', '').replace('…', '本次未能完成。');
            }
          }
          const record = { tool: next.tool, input: input.slice(0, 1200), result: result || '没有匹配记录。' };
          job.steps.push(record);
          if (next.tool === 'searchFile' && record.result.startsWith('截图可见内容')) {
            const number = next.args.material;
            if (state.sources[number - 1]?.kind === 'image' && !job.images?.includes(number)) {
              (job.images ??= []).push(number);
            }
          }
          job.calls.shift();
          turn.progress = job.calls[0] ? progress[job.calls[0].tool] : '正在核对线索…';
        } else {
          const finishOnly =
            Boolean(job.draft) || job.rounds >= 12 || job.steps.length >= 20 || Date.now() - job.started > 8 * 60_000;
          const decision = await this.tools.model.step(
            {
              codeGraph: true,
              webTools: true,
              ...(this.tools.runtime && { runtimeTools: true }),
              ...(this.tools.model.evidence && state.sources.some(source => source.kind !== 'image') && { evidenceTools: true }),
              visualAnswer: true,
              question: turn.question,
              history: state.turns
                .slice(0, -1)
                .slice(-8)
                .map((t) => ({ question: t.question, answer: ((t.answer??'')+(t.flow?.length?'\n流程：'+t.flow.join(' → '):'')).slice(0,3500) })),
              materials: state.sources.map(
                (s, i) => i + 1 + ' ' + { log: '登记日志', image: '截图', file: '日志附件' }[s.kind] + ' ' + s.name,
              ),
              steps: job.steps,
              finishOnly,
              ...(job.draft ? { draft: job.draft } : {}),
            },
            signal,
          );
          if ('answer' in decision) {
            if (finishOnly || !job.steps.length) {
              finish(decision.answer,decision.flow);
            } else {
              job.draft = decision.answer;
              turn.progress = '正在核对结论…';
            }
          } else if (finishOnly) finish('查到了部分记录，具体原因还不清楚。');
          else {
            job.calls = decision.calls;
            job.rounds++;
            turn.progress = progress[decision.calls[0]!.tool];
          }
        }
        job.failures = 0;
      } catch (error) {
        if (this.closed.signal.aborted) {
          await this.release(key, raw);
          return;
        }
        if (error instanceof DomainError && [401, 403].includes(error.statusCode))
          finish('当前会话的读取权限已失效。');
        else if (++job.failures >= 3) finish('本次调查中断，暂时查不到结论。');
        else delay = 4000 * job.failures;
      }
      if (this.closed.signal.aborted) {
        await this.release(key, raw);
        return;
      }
      await this.save(key, raw, state, delay);
    }
  }
}
