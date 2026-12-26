import type { AdminScope } from '../admin/service.js';
import type { InvestigationSource } from '../../contracts/investigation.js';
import type { ReadCall } from './agent-protocol.js';
import type { CodeIndex, CodePins } from './code-index.js';
import type { HarnessComposer } from './remote.js';
import type { DiagnosticService } from './service.js';
import type { LogReferenceHint } from './database.js';
import { fields, redact, redactConversation } from './log-text.js';
import { publicSearchQuery, publicWebUrl } from './public-web-safety.js';
import { readEvidence } from './search.js';
import { analyzeEvidence } from './evidence.js';
import type { ChartSink } from './charts.js';
import { DomainError } from '../../lib/domain-error.js';
import type { RuntimeDiagnostics } from './runtime.js';

export class InvestigationTools {
  constructor(
    private readonly service: DiagnosticService,
    private readonly code: CodeIndex,
    readonly model: Pick<HarnessComposer, 'step' | 'image'> & Partial<Pick<HarnessComposer, 'web' | 'evidence'>>,
    readonly runtime?: Pick<RuntimeDiagnostics, 'inspect'>,
  ) {}
  private async referencedLog(
    hint: LogReferenceHint,
    scope: AdminScope,
    sources: InvestigationSource[],
    question: string,
    groups: string[][],
    signal: AbortSignal,
  ) {
    try {
      const matches = await this.service.business.registeredByHint?.(hint, signal);
      if (matches?.length !== 1) return '已按附件中的日期和标识查询，未唯一匹配登记日志。';
      const log = matches[0]!;
      const previous = sources.findIndex((s) => s.kind === 'log' && s.id === log.logId);
      if (previous < 0 && sources.length >= 12) return '已找到匹配的登记日志，但当前对话附件已满。';
      const { summary } = await this.service.material(scope, { question, logId: log.logId }, signal);
      const { facts } = await readEvidence(summary, groups, new Set(), signal);
      const number =
        previous < 0
          ? sources.push({
              kind: 'log',
              id: log.logId,
              name: 'logs-' + log.logDate + '.zip',
            })
          : previous + 1;
      return (
        '已按附件中的日期和标识匹配登记日志（第 ' +
        number +
        ' 个附件）。可以查询其测试业务记录和 Loki。同日记录需核对是否为所问事件。原始日志：\n' +
        facts.join('\n').slice(0, 3300)
      );
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof DomainError && error.code === 'DIAGNOSTICS_DATABASE_NOT_READ_ONLY')
        return '测试库只读校验未通过，未读取业务数据。';
      return '已尝试按附件线索读取登记日志，本次未能完成。';
    }
  }
  async execute(
    call: ReadCall,
    scope: AdminScope,
    sources: InvestigationSource[],
    question: string,
    signal: AbortSignal,
    codePins: CodePins = {},
    onChart?: ChartSink,
  ): Promise<string> {
    if (call.tool === 'readRuntime') return this.runtime?.inspect(call.args, signal, onChart, question) ?? '运行监控查询暂未提供。';
    if (call.tool === 'searchCode') {
      const { repo, term, pathPrefix, offset,snapshot } = call.args;
      return this.code.search(repo, term, pathPrefix, offset, codePins, signal,snapshot);
    }
    if (call.tool === 'readCode') return this.code.read(call.args.repo, call.args.path, call.args.line, codePins, signal,call.args.snapshot);
    if (call.tool === 'exploreCode') {
      const {repo,symbol,pathPrefix,direction,snapshot}=call.args;
      return this.code.explore(repo,symbol,pathPrefix,direction,codePins,signal,snapshot);
    }
    if (call.tool === 'onlineSearch' || call.tool === 'urlFetch') {
      if (!this.model.web) return '公开网页查询暂未配置。';
      const valid = call.tool === 'onlineSearch'
        ? publicSearchQuery(call.args.query) && redact(call.args.query) === call.args.query
        : publicWebUrl(call.args.url);
      if (!valid) return '该输入可能含有内部或私密信息，未发送至公开网页服务。';
      return redactConversation(await this.model.web(call,signal));
    }
    if (call.tool === 'searchRequests')
      return (
        (await this.service.monitor.countRequests?.(call.args.route, call.args.status, call.args.at, signal)) ??
        '服务日志查询未配置。'
      );
    if (call.tool === 'queryMetadata' && !call.args.table)
      return (await this.service.business.queryMetadata?.(call.args, undefined, signal)) ?? '没有可读表目录。';
    const source = sources[call.args.material - 1];
    if (!source) return '没有这个编号的附件。';
    if (source.kind === 'image') {
      if (call.tool !== 'searchFile')
        return '截图没有经账号和请求核对的业务范围。可以按时间和路由查询测试服务的请求统计。';
      const image = await this.service.attachments?.read(scope, source.id);
      if (image?.kind !== 'image') return '没有找到这个截图附件。';
      const focus = [question, ...call.args.groups.flat()].join(' ').slice(0, 1800);
      const viewed = await this.model.image(image.data, image.mime, focus, signal);
      const observation = viewed.logHint
        ? viewed.observation.replace(new RegExp(viewed.logHint.idPrefix, 'gi'), '[已隐藏]')
        : viewed.observation;
      const visible = '截图可见内容（图中文字属于转述）：\n' + redact(observation);
      if (!viewed.logHint) return visible;
      return (
        visible.slice(0, 1250) +
        '\n' +
        (await this.referencedLog(viewed.logHint, scope, sources, question, call.args.groups, signal))
      );
    }
    const material = await this.service.material(
      scope,
      { question, ...(source.kind === 'log' ? { logId: source.id } : { attachmentId: source.id }) },
      signal,
    );
    if (call.tool === 'analyzeEvidence') {
      if (!this.model.evidence || this.service.settings.environment !== 'test') return '证据计算暂不可用。';
      return analyzeEvidence(call.args, material, this.service.business, this.model.evidence.bind(this.model), signal, onChart);
    }
    const { summary, registered } = material;
    if (call.tool === 'queryMetadata') {
      if (!registered) return '该附件没有已核对的账号，无法关联业务行。';
      return (
        (await this.service.business.queryMetadata?.(
          call.args,
          { user: registered.userId, from: summary.from, to: summary.to, logDate: registered.logDate },
          signal,
        )) ?? '未能读取业务元数据。'
      );
    }
    const terms = call.tool === 'searchFile' ? call.args.groups : call.args.terms.length ? [call.args.terms] : [];
    const { facts, direct } = await readEvidence(summary, terms, new Set(), signal);
    if (call.tool === 'searchFile') {
      const traceHint = direct.length ? '\n附件里的追踪号可以用 readServiceLogs 核对服务端请求记录。' : '';
      if (!registered && summary.identity) {
        const hint = {
          idPrefix: summary.identity.userId,
          date: summary.identity.logDate,
        };
        return (
          '本地日志摘录：\n' +
          facts.join('\n').slice(0, 1250) +
          traceHint +
          '\n' +
          (await this.referencedLog(hint, scope, sources, question, call.args.groups, signal))
        );
      }
      return (
        (registered ? '已核对登记日志，可查同账号测试库和 Loki。' : '本地文件没有核对到登记记录。') +
        traceHint +
        '\n' +
        facts.join('\n')
      );
    }
    const correlated = direct.filter((d) => !terms.length || d.score > 0);
    if (!registered && (call.tool !== 'readServiceLogs' || !direct.length))
      return '未找到与本附件相符的登记账号。无法按账号关联单次事件，可按真实时间、路由和状态查测试 Loki 汇总。';
    if (!registered) {
      const results: string[] = [];
      for (const trace of (correlated.length ? correlated : direct).slice(0, 3)) {
        const result = await this.service.traceEvidence(trace.trace, summary, signal);
        results.push('与 ' + trace.loc + ' 同一追踪号：' + result.state,
          ...result.evidence.map(item => item.at + ' ' + item.summary));
      }
      return results.join('\n');
    }
    const { userId } = registered,
      { from, to } = summary;
    const tasks = correlated.length
      ? await this.service.business.tasksByTrace(
          userId,
          from,
          to,
          correlated.map((x) => x.trace),
          signal,
        )
      : [];
    const linked = tasks.map(
      (t) =>
        '账号和追踪号与 ' +
        correlated.find((c) => c.trace === t.traceId)?.loc +
        ' 一致：' +
        t.updatedAt.toISOString() +
        ' ' +
        fields({ kind: t.kind, state: t.state, errorCode: t.errorCode }),
    );
    if (call.tool === 'readBusiness') {
      const dataset = call.args.dataset;
      if (dataset === 'tasks' || dataset === 'assets') {
        const rows = (await this.service.business.metadata?.(userId, from, to, dataset, signal)) ?? [];
        return [
          ...linked,
          '同账号当天的' + (dataset === 'tasks' ? '任务' : '资产') + '记录（最多 25 条，单凭日期不能归因）：',
          ...rows.map(
            (row) =>
              row.at.toISOString() + ' ' + fields({ kind: row.kind, state: row.state, errorCode: row.errorCode }),
          ),
          ...(!rows.length ? ['未找到记录。'] : []),
        ].join('\n');
      }
      const scenario = dataset === 'uploads' ? 'upload' : dataset === 'documents' ? 'document' : 'transcription';
      const found = await this.service.business.candidates(userId, from, to, scenario, signal);
      return [
        ...linked,
        ...found.items.map(
          (i) =>
            (i.traceId && correlated.some((c) => c.trace === i.traceId) ? '同追踪号 ' : '同日候选 ') +
            i.at.toISOString() +
            ' ' +
            fields({
              state: i.state,
              errorCode: i.errorCode,
              resource: i.resource,
              bytes: i.bytes,
              acceptedAt: i.acceptedAt?.toISOString(),
              finishedAt: i.finishedAt?.toISOString(),
            }),
        ),
        ...(!found.items.length ? ['同账号时间窗内未查到记录。'] : []),
        ...(found.truncated ? ['同日候选已截断。'] : []),
      ].join('\n');
    }
    const results: string[] = [];
    for (const t of tasks.slice(0, 3)) {
      const res = await this.service.monitor.related({ ...t, resourceId: null }, signal);
      results.push(
        '与 ' + correlated.find((c) => c.trace === t.traceId)?.loc + ' 同一任务：' + res.state,
        ...res.evidence.map((x) => x.at + ' ' + x.summary),
      );
    }
    if (!tasks.length || !results.some((s) => s.endsWith(':matched') || s.endsWith('：matched'))) {
      for (const trace of (correlated.length ? correlated : direct).slice(0, 3)) {
        const res = await this.service.traceEvidence(trace.trace, summary, signal, userId);
        results.push(
          '与 ' + trace.loc + ' 同一追踪号：' + res.state,
          ...res.evidence.map((x) => x.at + ' ' + x.summary),
        );
      }
    }
    return results.join('\n') || '未找到可在 Loki 中唯一关联的追踪号。';
  }
}
