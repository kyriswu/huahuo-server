import type { Evidence } from '../../contracts/diagnostics.js';
import type { DiagnosticSettings } from './config.js';
import type { Candidate } from './database.js';
import { readJsonResponse, type LokiState } from './remote.js';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const roles = new Set(['api-server', 'worker', 'scheduler']);
const definitions: Record<string, string> = {
  'task.step.started': '后台开始执行一个任务步骤',
  'task.step.finished': '后台完成一个任务步骤',
  'task.step.error': '后台执行任务步骤时记录异常',
  'http.server.completed': '服务端请求处理结束',
  'task.recovery.deferred': '任务恢复检查需要等待',
  'task.recovery.failed': '任务恢复检查记录异常',
};
const messages: Record<string, string> = {
  'FunASR compute ready for upload': '转写处理节点已就绪',
  'FunASR upload started': '转写服务开始接收原文件',
};
function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}
export interface LokiEvidence {
  state: LokiState;
  evidence: Evidence[];
}
export interface MonitoringReader {
  related(candidate: Candidate, signal: AbortSignal): Promise<LokiEvidence>;
}

export class LokiReader implements MonitoringReader {
  constructor(private readonly settings: DiagnosticSettings, private readonly request = fetch) {}

  async related(candidate: Candidate, signal: AbortSignal): Promise<LokiEvidence> {
    const field = candidate.taskId ? 'taskId' : 'resourceId';
    const id = candidate.taskId ?? candidate.resourceId;
    if (!id || !uuid.test(id)) return { state: 'unscoped', evidence: [] };
    const env = this.settings.environment === 'production' ? 'prod' : 'test';
    const created = candidate.at.getTime(), updated = candidate.updatedAt.getTime();
    if (!Number.isFinite(created) || !Number.isFinite(updated)) return { state: 'unscoped', evidence: [] };
    const start = Math.max(0, created - 120_000);
    const end = Math.min(Date.now() + 300_000, Math.max(created, updated) + 300_000, start + 86_400_000);
    if (end <= start) return { state: 'unscoped', evidence: [] };
    const url = new URL('/loki/api/v1/query_range', this.settings.lokiOrigin);
    // Equality to an identifier read from this environment's user-scoped DB
    // is required, even when the client log supplied the same traceId.
    url.searchParams.set('query', `{env="${env}",service="huahuo-server",role=~"api-server|worker|scheduler"} |= "${id}" | json | ${field}="${id}"`);
    url.searchParams.set('start', String(BigInt(Math.trunc(start)) * 1_000_000n));
    url.searchParams.set('end', String(BigInt(Math.trunc(end)) * 1_000_000n));
    url.searchParams.set('limit', '30');
    url.searchParams.set('direction', 'backward');
    try {
      const headers: Record<string, string> = { Accept: 'application/json' };
      if (this.settings.lokiToken) headers.Authorization = 'Bearer ' + this.settings.lokiToken;
      const decoded = object(await readJsonResponse(await this.request(url, {
        method: 'GET', headers, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
      }), 512 * 1024));
      const data = object(decoded?.data);
      if (decoded?.status !== 'success' || data?.resultType !== 'streams' || !Array.isArray(data.result))
        return { state: 'unavailable', evidence: [] };
      const matches: Evidence[] = [];
      for (const rawStream of data.result) {
        const stream = object(rawStream), labels = object(stream?.stream);
        if (!labels || labels.env !== env || labels.service !== 'huahuo-server' || typeof labels.role !== 'string' ||
            !roles.has(labels.role) || !Array.isArray(stream?.values)) continue;
        for (const rawValue of stream.values) {
          if (!Array.isArray(rawValue) || typeof rawValue[0] !== 'string' || !/^\d{16,20}$/.test(rawValue[0]) ||
              typeof rawValue[1] !== 'string') continue;
          const time = Number(BigInt(rawValue[0]) / 1_000_000n);
          if (time < start || time > end) continue;
          let row: Record<string, unknown> | undefined;
          try { row = object(JSON.parse(rawValue[1])); } catch { continue; }
          if (!row || row[field] !== id || row.env !== env || row.service !== 'huahuo-server' || row.role !== labels.role) continue;
          if (candidate.traceId && typeof row.traceId === 'string' && row.traceId !== candidate.traceId) continue;
          const summary = (typeof row.event === 'string' && Object.hasOwn(definitions, row.event) ? definitions[row.event] : undefined)
            ?? (typeof row.msg === 'string' && Object.hasOwn(messages, row.msg) ? messages[row.msg] : undefined)
            ?? '已找到该对象的一条关联服务日志';
          matches.push({ source: 'loki', at: new Date(time).toISOString(), summary });
        }
      }
      matches.sort((a, b) => b.at.localeCompare(a.at));
      return { state: matches.length ? 'matched' : 'no-match', evidence: matches.slice(0, 6) };
    } catch {
      return { state: 'unavailable', evidence: [] };
    }
  }
}
