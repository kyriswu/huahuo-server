import type { AdminScope } from '../admin/service.js';
import type { InvestigationSource } from '../../contracts/investigation.js';
import type { ReadCall } from './agent-protocol.js';
import type { CodeIndex } from './code-index.js';
import type { HarnessComposer } from './remote.js';
import type { DiagnosticService } from './service.js';
import { fields, redact } from './log-text.js';
import { readEvidence } from './search.js';

export class InvestigationTools {
  constructor(
    private readonly service: DiagnosticService,
    private readonly code: CodeIndex,
    readonly model: Pick<HarnessComposer, 'step' | 'image'>,
  ) {}
  async execute(
    call: ReadCall,
    scope: AdminScope,
    sources: InvestigationSource[],
    question: string,
    signal: AbortSignal,
  ): Promise<string> {
    if (call.tool === 'searchCode') {
      const { repo, term, pathPrefix, offset } = call.args;
      return this.code.search(repo, term, pathPrefix, offset);
    }
    if (call.tool === 'readCode') return this.code.read(call.args.repo, call.args.path, call.args.line);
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
      return (
        '截图可见内容（图中文字属于转述）：\n' + redact(await this.model.image(image.data, image.mime, focus, signal))
      );
    }
    const { summary, registered } = await this.service.material(
      scope,
      { question, ...(source.kind === 'log' ? { logId: source.id } : { attachmentId: source.id }) },
      signal,
    );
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
    if (call.tool === 'searchFile')
      return (
        (registered ? '已核对登记日志，可查同账号测试库和 Loki。' : '本地文件没有核对到登记记录。') +
        '\n' +
        facts.join('\n')
      );
    if (!registered)
      return '未找到与本附件相符的登记账号。无法按账号关联单次事件，可按真实时间、路由和状态查测试 Loki 汇总。';
    const { userId } = registered,
      { from, to } = summary;
    const correlated = direct.filter((d) => !terms.length || d.score > 0);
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
      for (const trace of correlated.slice(0, 3)) {
        const res = await this.service.monitor.byUserTrace(userId, trace.trace, from, to, signal);
        results.push(
          '与 ' + trace.loc + ' 同一账号和追踪号：' + res.state,
          ...res.evidence.map((x) => x.at + ' ' + x.summary),
        );
      }
    }
    return results.join('\n') || '未找到可在 Loki 中唯一关联的追踪号。';
  }
}
