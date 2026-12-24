import { randomUUID } from 'node:crypto';
import type { DiagnosticResult, DiagnosticScenario, DiagnosticTurn, Evidence } from '../../contracts/diagnostics.js';
import { DomainError } from '../../lib/domain-error.js';
import type { AppConfig } from '../../config/config.js';
import type { AdminScope } from '../admin/service.js';
import type { StoragePort } from '../storage/port.js';
import { downloadLogBytes, maxArchiveBytes, parseLogArchive, type LogSummary } from './archive.js';
import type { DiagnosticSettings } from './config.js';
import type { BusinessReader, Candidate, RegisteredLog } from './database.js';
import type { Attachments } from './attachments.js';
import type { MonitoringReader } from './loki.js';
import type { DiagnosticComposer } from './remote.js';
import { fields, redact } from './log-text.js';
import { literalTerms, needsSearch, readEvidence } from './search.js';

const maxCached = 32;
const maxCacheBytes = 96 * 1024 * 1024;
const cacheMs = 30 * 60_000;
const taskStates: Record<string, string> = {
  queued: '排队中', running: '处理中', retry_scheduled: '等待下一次执行', waiting_external: '等待处理结果',
  reconciling: '核对处理中', cancel_requested: '等待取消', succeeded: '已完成', failed: '已失败', cancelled: '已取消',
};
const errorMeaning: Record<string, string> = {
  FUNASR_COMPUTE_TIMEOUT: '等待转写计算资源超时',
  DOCUMENT_PARSER_QUEUE_TIMEOUT: '等待文档解析排队超时',
  DOCUMENT_PARSER_STARTUP_TIMEOUT: '等待文档解析服务启动超时',
};
function databaseEvidence(scenario: DiagnosticScenario, item: Candidate): Evidence[] {
  const output: Evidence[] = [];
  if (item.resource !== 'unknown') output.push({
    source: 'database', at: item.at.toISOString(),
    summary: item.resource === 'linked-ready' ? '已核对原文件保存记录及资产关联' : '已找到原文件保存记录',
  });
  if (scenario !== 'upload') output.push({
    source: 'database', at: (item.finishedAt ?? item.updatedAt).toISOString(),
    summary: '对应任务状态为' + (item.state ? taskStates[item.state] ?? '待核对' : '待核对'),
  });
  if (item.errorCode && Object.hasOwn(errorMeaning, item.errorCode)) output.push({
    source: 'database', at: (item.finishedAt ?? item.updatedAt).toISOString(), summary: errorMeaning[item.errorCode]!,
  });
  if (item.acceptedAt) output.push({ source: 'database', at: item.acceptedAt.toISOString(), summary: '处理服务已记录接单时间' });
  return output;
}

interface Cached { summary: LogSummary; expires: number; registered?: RegisteredLog }
export interface CaseMaterial {
  summary: LogSummary; registered?: RegisteredLog;
}
export class DiagnosticService {
  private readonly summaries = new Map<string, Cached>();
  constructor(
    readonly settings: DiagnosticSettings,
    private readonly appConfig: AppConfig,
    readonly business: BusinessReader,
    private readonly storage: Pick<StoragePort, 'read'>,
    private readonly composer: DiagnosticComposer,
    readonly monitor: MonitoringReader,
    readonly attachments?: Attachments,
  ) {}

  private cacheKey(scope: AdminScope, id: string) { return scope.adminId + '/' + scope.sessionId + '/' + id; }
  private prune() {
    const now = Date.now();
    for (const [key, value] of this.summaries) if (value.expires <= now) this.summaries.delete(key);
  }
  private remember(key: string, summary: LogSummary, registered?: RegisteredLog) {
    this.prune();
    this.summaries.delete(key);
    let bytes = summary.byteLength;
    for (const item of this.summaries.values()) bytes += item.summary.byteLength;
    while (this.summaries.size >= maxCached || bytes > maxCacheBytes) {
      const oldest = this.summaries.entries().next().value;
      if (!oldest) break;
      bytes -= oldest[1].summary.byteLength;
      this.summaries.delete(oldest[0]);
    }
    this.summaries.set(key, { summary, registered, expires: Date.now() + cacheMs });
  }

  async attach(scope: AdminScope, bytes: Buffer, signal: AbortSignal, format: 'text' | 'jsonl' = 'jsonl') {
    let summary = await parseLogArchive(bytes, undefined, signal, format);
    let registered: RegisteredLog | undefined;
    if (summary.identity && bytes.length >= 4 && bytes.readUInt32LE(0) === 0x04034b50 && this.appConfig.storageDriver === 'aliyun-oss') {
      // Header values only locate possible copies. Only byte-identical, version-pinned
      // registered archives establish account scope for subsequent evidence queries.
      try {
        const copies = await this.business.registeredCopies(summary.identity, bytes.length, signal);
        for (const copy of copies) {
          if (copy.bucket !== this.appConfig.storageAliyunOss?.bucket || copy.size !== bytes.length) continue;
          const stream = await this.storage.read(copy.resourceId, undefined, copy.version, signal);
          let offset = 0, equal = true;
          try {
            for await (const chunk of stream) {
              signal.throwIfAborted();
              const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
              if (!data.equals(bytes.subarray(offset, offset + data.length))) { equal = false; break; }
              offset += data.length;
            }
          } finally { stream.destroy(); }
          if (equal && offset === bytes.length) {
            summary = await parseLogArchive(bytes, copy, signal);
            registered = copy; break;
          }
        }
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof DomainError && error.code === 'DIAGNOSTICS_DATABASE_NOT_READ_ONLY') throw error;
      }
    }
    // A locally supplied header is only a lookup hint; byte-identical registration
    // still controls whether this attachment itself has a trusted account scope.
    if (registered) delete summary.identity;
    if (this.attachments) return this.attachments.log(scope,summary,registered);
    const attachmentId = randomUUID();
    this.remember(this.cacheKey(scope, 'attachment/' + attachmentId), summary, registered);
    return { attachmentId };
  }

  async material(scope: AdminScope, input: DiagnosticTurn, signal: AbortSignal): Promise<CaseMaterial> {
    this.prune();
    if (Boolean(input.logId) === Boolean(input.attachmentId)) throw new DomainError(400, 'DIAGNOSTICS_SOURCE_REQUIRED');
    if (input.attachmentId) {
      if (this.attachments) {
        const value=await this.attachments.read(scope,input.attachmentId);
        if (value.kind!=='log') throw new DomainError(400,'DIAGNOSTICS_ARCHIVE_INVALID');
        if (value.registered) await this.recheckLog(value.registered,signal);
        return value;
      }
      const cached = this.summaries.get(this.cacheKey(scope, 'attachment/' + input.attachmentId));
      if (!cached) throw new DomainError(404, 'DIAGNOSTICS_ATTACHMENT_EXPIRED');
      if (cached.registered) await this.recheckLog(cached.registered, signal);
      this.remember(this.cacheKey(scope, 'attachment/' + input.attachmentId), cached.summary, cached.registered);
      return { summary: cached.summary, registered: cached.registered };
    }
    const registered = await this.business.registeredLog(input.logId!, signal);
    if (!registered) throw new DomainError(404, 'CLIENT_LOG_NOT_FOUND');
    if (this.appConfig.storageDriver !== 'aliyun-oss' || this.appConfig.storageAliyunOss?.bucket !== registered.bucket)
      throw new DomainError(503, 'CLIENT_LOG_STORAGE_UNAVAILABLE');
    const key = this.cacheKey(scope, 'log/' + registered.logId + '/' + registered.version);
    const cached = this.summaries.get(key);
    if (cached) return { summary: cached.summary, registered };
    if (!Number.isSafeInteger(registered.size) || registered.size < 1 || registered.size > maxArchiveBytes)
      throw new DomainError(413, 'DIAGNOSTICS_ARCHIVE_LIMIT');
    const stream = await this.storage.read(registered.resourceId, undefined, registered.version, signal)
      .catch(() => { throw new DomainError(503, 'CLIENT_LOG_STORAGE_UNAVAILABLE'); });
    const summary = await parseLogArchive(await downloadLogBytes(stream, registered.size, signal), registered, signal);
    this.remember(key, summary);
    return { summary, registered };
  }

  private async recheckLog(registered: RegisteredLog, signal: AbortSignal) {
    const current = await this.business.registeredLog(registered.logId, signal);
    if (!current || current.version !== registered.version || current.userId !== registered.userId ||
        current.resourceId !== registered.resourceId || current.bucket !== registered.bucket || current.logDate !== registered.logDate)
      throw new DomainError(404, 'CLIENT_LOG_NOT_FOUND');
  }

  async traceEvidence(trace: string, { from, to }: Pick<LogSummary, 'from' | 'to'>, signal: AbortSignal, userId?: string) {
    const scoped = userId ? await this.monitor.byUserTrace(userId, trace, from, to, signal) : undefined;
    if (scoped?.state === 'matched' || scoped?.state === 'unavailable') return scoped;
    const failure = await this.monitor.byHttpFailure?.(trace, from, to, signal);
    return failure && failure.state !== 'unscoped' ? failure : scoped ?? { state: 'unscoped' as const, evidence: [] };
  }

  async turn(scope: AdminScope, input: DiagnosticTurn, signal: AbortSignal): Promise<DiagnosticResult> {
    const { summary, registered } = await this.material(scope, input, signal);
    const history = (input.history ?? []).map(pair => ({
      question: redact(pair.question).slice(0, 1500), answer: redact(pair.answer).slice(0, 1500),
    }));
    const query = { question: redact(input.question).slice(0, 1500) || '[已隐藏]', history };
    // The business templates only supplement file evidence. They never gate a chat turn.
    const scenario = registered ? businessTopic(input.question, history.map(p => p.question), input.previous) : 'unknown';
    const sources: DiagnosticResult['sources'] = { archive: 'read', database: 'not-requested', loki: 'unscoped' };
    let candidates: Candidate[] = [], limited = false;
    let groups = literalTerms(query.question);
    const search = async () => {
      if (!needsSearch(summary)) return;
      try {
        const terms = await this.composer.search(query, signal);
        if (terms.length) groups = terms;
      } catch { signal.throwIfAborted(); }
    };
    const business = async () => {
      if (!registered || scenario === 'unknown') return;
      try {
        const found = await this.business.candidates(registered.userId, summary.from, summary.to, scenario, signal);
        candidates = found.items; limited = found.truncated; sources.database = 'read';
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof DomainError && error.code === 'DIAGNOSTICS_DATABASE_NOT_READ_ONLY') throw error;
        sources.database = 'unavailable';
      }
    };
    await Promise.all([search(), business()]);
    const { facts: localFacts, traces, direct } = await readEvidence(summary, groups, new Set(candidates.flatMap(x => x.traceId ? [x.traceId] : [])), signal);
    const facts: string[] = [];
    const evidence: Evidence[] = [];
    if (sources.database === 'unavailable') facts.push('测试业务库本次未能读取。');
    if (sources.database === 'read') {
      const explicit = candidates.filter(item => [item.id, item.taskId, item.assetId, item.resourceId]
        .some(id => id && input.question.toLowerCase().includes(id.toLowerCase())));
      const correlated = candidates.filter(item => item.traceId && traces.has(item.traceId));
      const window = timeHint(input.question, summary.from);
      const byTime = window ? (correlated.length ? correlated : candidates).filter(item =>
        item.at.getTime() >= window[0] && item.at.getTime() < window[1]) : [];
      const hits = explicit.length ? explicit : byTime.length ? byTime : correlated;
      const matched = !limited && hits.length === 1 ? hits[0] : undefined;
      if (!matched) {
        facts.push('该账号该日测试库的相关记录有' + (limited ? '至少 ' : ' ') + candidates.length +
          ' 条，无法把其中某条与所问事件唯一对应。');
        for (const item of candidates.slice(0, 4)) facts.push('同账号同日候选记录，尚未与问题对应：' +
          item.at.toISOString() + ' ' + fields({ state: item.state, errorCode: item.errorCode, bytes: item.bytes }));
      } else {
        if (!explicit.length && !correlated.includes(matched)) facts.push('以下记录按用户提供的时间与同账号记录匹配，缺少追踪号确认。');
        evidence.push(...databaseEvidence(scenario, matched));
        const details = fields({ state: matched.state, errorCode: matched.errorCode, bytes: matched.bytes });
        if (details) facts.push('已关联的测试库记录 ' + details);
        if (matched.logState && matched.state !== matched.logState) facts.push('任务状态与处理日志状态不同，最终状态待定。');
        try {
          const monitoring = await this.monitor.related(matched, signal);
          sources.loki = monitoring.state;
          evidence.push(...monitoring.evidence);
        } catch { signal.throwIfAborted(); sources.loki = 'unavailable'; }
        if (sources.loki === 'no-match') facts.push('共享 Loki 中该测试记录在查询时间窗内未匹配到日志。');
        if (sources.loki === 'unavailable') facts.push('本次未能读取 Loki。');
        facts.push(...evidence.slice(0, 8).map(e => e.source + ' ' + e.at + ' ' + redact(e.summary).slice(0, 1000)));
      }
    }
    if (registered && direct.length && evidence.length === 0) {
      // A trace can belong to any business task, independent of the feature name.
      try {
        const tasks = await this.business.tasksByTrace(registered.userId, summary.from, summary.to, direct.map(t => t.trace), signal);
        sources.database = 'read';
        const task = tasks[0];
        for (const item of tasks) {
          const loc = direct.find(t => t.trace === item.traceId)?.loc;
          facts.push('测试库任务与' + loc + '的追踪号和账号一致，' + item.updatedAt.toISOString() + ' ' +
            fields({ kind: item.kind, state: item.state, errorCode: item.errorCode }));
        }
        const log = task ? await this.monitor.related({ taskId: task.taskId, traceId: task.traceId, resourceId: null,
          at: task.at, updatedAt: task.updatedAt }, signal) :
          await this.traceEvidence(direct[0]!.trace, summary, signal, registered.userId);
        sources.loki = log.state; evidence.push(...log.evidence);
        for (const item of log.evidence.slice(0, 4)) facts.push('Loki ' + item.at + ' ' + redact(item.summary).slice(0, 1000));
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof DomainError && error.code === 'DIAGNOSTICS_DATABASE_NOT_READ_ONLY') throw error;
        facts.push('本次未能完成服务端追踪核对。');
      }
    }
    if (!registered && direct[0]) {
      const log = await this.traceEvidence(direct[0].trace, summary, signal);
      sources.loki = log.state; evidence.push(...log.evidence);
      for (const item of log.evidence) facts.push('Loki ' + item.at + ' ' + item.summary);
    }
    const answer = await this.composer.chat({ ...query, facts: [...facts, ...localFacts].slice(0, 56) }, signal);
    if (registered) await this.recheckLog(registered, signal);
    // Old open tabs still understand the previous response envelope during rollout.
    return { environment: this.settings.environment, answer, scenario, evidence, sources, choices: [],
      report: { title: '日志回答', explanation: answer, customerReply: '', nextStep: '', confidence: 'partial' } };
  }
}

function businessTopic(question: string, history: string[], previous?: DiagnosticScenario): DiagnosticScenario {
  function identify(text: string): DiagnosticScenario {
    if (/转写|转录|转文字|语音识别|录音.*字|音频.*文字|funasr|transcri/i.test(text)) return 'transcription';
    if (/上传|保存文件|传完|传上|upload/i.test(text)) return 'upload';
    if (/文档|解析|预览|打不开文件|pdf|document/i.test(text)) return 'document';
    return 'unknown';
  }
  const current = identify(question);
  if (current !== 'unknown') return current;
  if (/^(?:\d{1,2}[:：点时]|上午|下午|晚上|那|后来|然后|它|这[次条个]|为什么|原因|几点|最后|成功了|失败了|重试|还要|需要)/.test(question))
    return history.toReversed().map(identify).find(topic => topic !== 'unknown') ?? previous ?? 'unknown';
  return 'unknown';
}

function timeHint(question: string, midnight: number): [number, number] | undefined {
  const hint = /(?:(上午|下午|晚上|中午|凌晨)\s*)?(\d{1,2})\s*(?:[:：](\d{2})|[点时](半|\d{1,2}分?)?)/.exec(question);
  if (!hint) return;
  let hour = Number(hint[2]);
  const minute = hint[4] === '半' ? 30 : Number.parseInt(hint[3] ?? hint[4] ?? '0', 10);
  if (hour > 23 || minute > 59) return;
  if (['下午','晚上','中午'].includes(hint[1] ?? '') && hour < 12) hour += 12;
  const from = midnight + (hour * 60 + minute) * 60_000;
  const margin = /大概|大约|左右|前后/.test(question) ? 15 * 60_000 : 0;
  return [from - margin, from + (hint[3] || hint[4] ? 60_000 : 3_600_000) + margin];
}
