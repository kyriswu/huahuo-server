import { createHmac, randomUUID } from 'node:crypto';
import type { DiagnosticReport, DiagnosticResult, DiagnosticScenario, DiagnosticTurn, Evidence } from '../../contracts/diagnostics.js';
import { DomainError } from '../../lib/domain-error.js';
import type { AppConfig } from '../../config/config.js';
import type { AdminScope } from '../admin/service.js';
import type { StoragePort } from '../storage/port.js';
import { downloadLogBytes, maxArchiveBytes, parseLogArchive, type ClientEvent, type LogSummary } from './archive.js';
import type { DiagnosticSettings } from './config.js';
import type { BusinessReader, Candidate, RegisteredLog } from './database.js';
import type { LokiEvidence, MonitoringReader } from './loki.js';
import type { ClientIssue, DiagnosticComposer, Finding, Plan } from './remote.js';

const maxCached = 32;
const cacheMs = 5 * 60_000;
const pendingStates = new Set(['queued', 'running', 'retry_scheduled', 'waiting_external', 'reconciling', 'cancel_requested']);
const taskStates: Record<string, string> = {
  queued: '排队中', running: '处理中', retry_scheduled: '等待下一次执行', waiting_external: '等待处理结果',
  reconciling: '核对处理中', cancel_requested: '等待取消', succeeded: '已完成', failed: '已失败', cancelled: '已取消',
};
const issueLabels: Record<ClientIssue, string> = {
  'upload-timeout': '手机记录了上传超时', 'microphone-denied': '手机记录了录音权限异常',
  'network-error': '手机记录了网络异常', 'other-error': '手机记录了异常事件', none: '手机记录了相关操作',
};
const stateLabels: Record<string, string> = { ready: '已有保存记录', deleting: '正在清理' };
const timeFormat = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
const safeCode = (code: string | null) => code && /^[A-Z][A-Z0-9_]{0,95}$/.test(code) ? code : null;

function findingFor(scenario: Exclude<DiagnosticScenario, 'unknown'>, item: Candidate): Finding {
  if (scenario === 'upload') return item.resource === 'linked-ready' ? 'upload-ready' : item.resource === 'ready' ? 'upload-unlinked' : 'upload-unknown';
  if (item.logState && item.logState !== item.state) return 'unknown-status';
  if (item.state === 'succeeded') return 'completed';
  if (item.state === 'failed') {
    if (scenario === 'transcription' && item.errorCode === 'FUNASR_COMPUTE_TIMEOUT') return 'failed-compute-wait';
    if (scenario === 'document' && item.errorCode === 'DOCUMENT_PARSER_QUEUE_TIMEOUT') return 'failed-parser-queue';
    if (scenario === 'document' && item.errorCode === 'DOCUMENT_PARSER_STARTUP_TIMEOUT') return 'failed-parser-start';
    return 'failed';
  }
  if (item.state === 'cancelled') return 'cancelled';
  return item.state && pendingStates.has(item.state) ? 'processing' : 'unknown-status';
}
function relevant(summary: LogSummary, scenario: DiagnosticScenario) {
  return summary.events.filter(event => scenario === 'unknown' || event.clue === scenario ||
    (scenario === 'transcription' && event.clue === 'microphone'));
}

function clientEvidence(events: ClientEvent[]): Evidence[] {
  return events.slice(0, 6).map(event => ({
    source: 'client', at: new Date(event.at).toISOString(),
    summary: issueLabels[event.issue] + (event.count > 1 ? `（累计 ${event.count} 次）` : ''),
  }));
}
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
  if (item.acceptedAt) output.push({ source: 'database', at: item.acceptedAt.toISOString(), summary: '处理服务已记录接单时间' });
  return output;
}

interface Cached { summary: LogSummary; expires: number }
interface CaseMaterial {
  summary: LogSummary; registered?: RegisteredLog;
}
export class DiagnosticService {
  private readonly summaries = new Map<string, Cached>();
  constructor(
    readonly settings: DiagnosticSettings,
    private readonly appConfig: AppConfig,
    private readonly business: BusinessReader,
    private readonly storage: Pick<StoragePort, 'read'>,
    private readonly composer: DiagnosticComposer,
    private readonly monitor: MonitoringReader,
  ) {}

  private cacheKey(scope: AdminScope, id: string) { return scope.adminId + '/' + scope.sessionId + '/' + id; }
  private prune() {
    const now = Date.now();
    for (const [key, value] of this.summaries) if (value.expires <= now) this.summaries.delete(key);
  }
  private remember(key: string, summary: LogSummary) {
    this.prune();
    while (this.summaries.size >= maxCached) this.summaries.delete(this.summaries.keys().next().value!);
    this.summaries.set(key, { summary, expires: Date.now() + cacheMs });
  }

  async attach(scope: AdminScope, bytes: Buffer, signal: AbortSignal) {
    const summary = await parseLogArchive(bytes, undefined, signal);
    // Manual attachments can supply local symptoms only. Remove all trace
    // values before retaining their small, bounded in-memory summary.
    for (const event of summary.events) delete event.trace;
    const attachmentId = randomUUID();
    this.remember(this.cacheKey(scope, 'attachment/' + attachmentId), summary);
    return { attachmentId };
  }

  private async material(scope: AdminScope, input: DiagnosticTurn, signal: AbortSignal): Promise<CaseMaterial> {
    this.prune();
    if (Boolean(input.logId) === Boolean(input.attachmentId)) throw new DomainError(400, 'DIAGNOSTICS_SOURCE_REQUIRED');
    if (input.attachmentId) {
      const cached = this.summaries.get(this.cacheKey(scope, 'attachment/' + input.attachmentId));
      if (!cached) throw new DomainError(404, 'DIAGNOSTICS_ATTACHMENT_EXPIRED');
      return { summary: cached.summary };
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

  private choiceId(scope: AdminScope, log: RegisteredLog, scenario: DiagnosticScenario, candidate: Candidate) {
    return createHmac('sha256', this.settings.signingKey)
      .update(JSON.stringify(['choice-v1', this.settings.environment, scope.adminId, scope.sessionId, log.logId, scenario, candidate.id])).digest('hex');
  }

  async turn(scope: AdminScope, input: DiagnosticTurn, signal: AbortSignal): Promise<DiagnosticResult> {
    const material = await this.material(scope, input, signal);
    const { summary, registered } = material;
    const plan = await this.composer.plan({
      question: input.question.trim(), previous: input.previous ?? 'unknown', clues: summary.clues,
    }, signal);
    const scenario = plan.scenario;
    const events = relevant(summary, scenario);
    const evidence = plan.focus === 'action' ? [] : clientEvidence(events);
    const sources: DiagnosticResult['sources'] = { archive: 'read', database: 'not-requested', loki: 'unscoped' };
    let choices: DiagnosticResult['choices'] = [];
    let selected: Candidate | undefined, selectedChoice: string | undefined;
    let truncated = summary.truncated;
    let finding: Finding;
    let monitoring: LokiEvidence = { state: 'unscoped', evidence: [] };

    if (plan.focus === 'action') finding = 'read-only';
    else if (!registered || (scenario === 'unknown' && summary.clues.includes('microphone'))) finding = 'local-only';
    else if (scenario === 'unknown') finding = 'choose-scenario';
    else {
      try {
        const candidates = await this.business.candidates(registered.userId, summary.from, summary.to, scenario, signal);
        sources.database = 'read';
        truncated ||= candidates.truncated;
        let candidatesForChoice = candidates.items;
        // A follow-up about a different processing stage keeps the previously
        // verified resource or asset when it can be matched in the same day.
        if (input.choice && input.previous && input.previous !== 'unknown' && input.previous !== scenario) {
          const previous = await this.business.candidates(registered.userId, summary.from, summary.to, input.previous, signal);
          const previousSelection = previous.items.find(item => this.choiceId(scope, registered, input.previous!, item) === input.choice);
          if (previousSelection && (previousSelection.resourceId || previousSelection.assetId)) {
            candidatesForChoice = candidatesForChoice.filter(item =>
              (previousSelection.resourceId !== null && item.resourceId === previousSelection.resourceId) ||
              (previousSelection.assetId !== null && item.assetId === previousSelection.assetId));
          }
        }
        const options = candidatesForChoice.map(candidate => ({
          candidate, id: this.choiceId(scope, registered, scenario, candidate),
        }));
        const traces = new Set(events.flatMap(event => event.trace ? [event.trace] : []));
        const correlated = options.filter(option => option.candidate.traceId && traces.has(option.candidate.traceId));
        const explicit = input.choice ? options.find(option => option.id === input.choice) : undefined;
        const retained = input.choice && input.previous && input.previous !== scenario &&
          candidatesForChoice !== candidates.items && !candidates.truncated && options.length === 1 ? options[0] : undefined;
        const exact = explicit ?? retained ?? (!input.choice && !candidates.truncated && !summary.truncated && correlated.length === 1 ? correlated[0] : undefined);
        if (!options.length) finding = 'no-match';
        else if (!exact) {
          finding = 'choose-target';
          choices = options.map(({ id, candidate }) => ({
            id, label: timeFormat.format(candidate.at) + (candidate.bytes !== null ? ` · ${(candidate.bytes / 1024 / 1024).toFixed(2)} MB` : ''),
          }));
        } else {
          selected = exact.candidate;
          selectedChoice = exact.id;
          finding = findingFor(scenario, selected);
          evidence.push(...databaseEvidence(scenario, selected));
          monitoring = await this.monitor.related(selected, signal);
          sources.loki = monitoring.state;
          evidence.push(...monitoring.evidence);
        }
      } catch (error) {
        if (signal.aborted) throw new DomainError(503, 'DIAGNOSTICS_CANCELLED');
        if (error instanceof DomainError && error.code === 'DIAGNOSTICS_DATABASE_NOT_READ_ONLY') throw error;
        sources.database = 'unavailable';
        finding = 'unavailable';
      }
    }

    const eventForReport = events.find(event =>
      !selected || (selected.traceId && event.trace === selected.traceId) ||
      Math.abs(event.at - selected.at.getTime()) <= 5 * 60_000);
    const report = await this.composer.report({ ...plan, finding, resource: selected?.resource ?? 'unknown',
      clientIssue: eventForReport?.issue ?? 'none', loki: sources.loki, truncated }, signal);
    if (registered) {
      const current = await this.business.registeredLog(registered.logId, signal);
      if (!current || current.version !== registered.version || current.userId !== registered.userId)
        throw new DomainError(404, 'CLIENT_LOG_NOT_FOUND');
    }
    const engineering = scope.role === 'superadmin' ? this.engineering(finding, scenario, events, selected, monitoring, summary, report, plan) : undefined;
    return {
      environment: this.settings.environment, scenario, report, choices, ...(selectedChoice && { selectedChoice }),
      sources, evidence: evidence.sort((a, b) => a.at.localeCompare(b.at)).slice(0, 20), ...(engineering && { engineering }),
    };
  }

  private engineering(finding: Finding, scenario: DiagnosticScenario, events: ClientEvent[], selected: Candidate | undefined,
    monitoring: LokiEvidence, summary: LogSummary, report: DiagnosticReport, plan: Plan) {
    const details = [`已读 ${summary.parts} 个日志分段、${summary.count} 条记录`];
    if (summary.truncated) details.push('客户端线索数量超过保留上限，未用于自动确认目标。');
    for (const event of events.slice(0, 4)) details.push(`part-${event.part}.jsonl 第 ${event.line} 行 · ${new Date(event.at).toISOString()}` + (event.code ? ` · ${event.code}` : ''));
    const codeLocations: string[] = [];
    if (selected) {
      if (selected.taskId) details.push('任务 ID ' + selected.taskId);
      if (selected.assetId) details.push('资产 ID ' + selected.assetId);
      if (selected.resourceId) details.push('原文件 ID ' + selected.resourceId);
      if (selected.traceId) details.push('业务 traceId ' + selected.traceId);
      if (selected.state) details.push('数据库状态 ' + (taskStates[selected.state] ? selected.state : stateLabels[selected.state] ? selected.state : 'unknown'));
      const code = safeCode(selected.errorCode);
      if (code) details.push('数据库错误码 ' + code);
      if (selected.acceptedAt) details.push('接单时间 ' + selected.acceptedAt.toISOString());
      if (selected.finishedAt) details.push('结束时间 ' + selected.finishedAt.toISOString());
      if (finding === 'failed-compute-wait') codeLocations.push('src/modules/funasr/jobs.ts · FUNASR_COMPUTE_TIMEOUT');
      if (finding === 'failed-parser-queue' || finding === 'failed-parser-start') codeLocations.push('src/lib/document-parser-machine/index.ts');
      if (scenario === 'transcription') codeLocations.push('src/modules/funasr/transcription-log.ts');
      if (scenario === 'document') codeLocations.push('src/modules/content-assets/file-extraction.ts');
    }
    if (monitoring.state === 'no-match') details.push('Loki 在受限查询范围内无已归属的记录。');
    if (monitoring.state === 'unavailable') details.push('Loki 查询暂不可用。');
    if (codeLocations.length) details.push('代码位置对应当前服务实现，历史客户端或服务版本仍需核实。');
    if (plan.focus === 'cause' || plan.focus === 'advice') details.push(report.nextStep);
    return { details, codeLocations };
  }
}
