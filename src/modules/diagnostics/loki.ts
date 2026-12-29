import type { Evidence } from '../../contracts/diagnostics.js';
import type { DiagnosticSettings } from './config.js';
import { fields } from './log-text.js';
import { httpTracePattern, tracePattern } from './archive.js';
import type { Candidate } from './database.js';
import { readJsonResponse, type LokiState } from './remote.js';

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const roles = new Set(['api-server', 'worker', 'scheduler']);
const definitions: Record<string, string> = {
  'task.step.started': '后台开始执行一个任务步骤',
  'task.step.finished': '后台完成一个任务步骤',
  'task.step.error': '后台执行任务步骤时记录异常',
  'http.server.completed': '服务端请求处理结束',
  'http.client.completed': '服务端依赖请求处理结束',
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
function httpFailureSummary(row: Record<string, unknown>) {
  const { event, statusCode, route } = row;
  if (event !== 'http.server.completed' || typeof statusCode !== 'number' || !Number.isInteger(statusCode) ||
      statusCode < 400 || statusCode > 599) return undefined;
  if (route === '/internal/v1/gateway/auth') return '网关鉴权返回 HTTP ' + statusCode;
  const routeLabel = typeof route === 'string' && /^\/api\/[A-Za-z0-9_:/.*-]{1,140}$/.test(route) ? ' · ' + route : '';
  return '服务端返回 HTTP ' + statusCode + routeLabel;
}
export interface LokiEvidence {
  state: LokiState;
  evidence: Evidence[];
}
type LogTarget = Pick<Candidate, 'taskId' | 'resourceId' | 'traceId' | 'at' | 'updatedAt'>;
export interface MonitoringReader {
  countRequests?(route:string,status:number,at:string,signal:AbortSignal):Promise<string>;
  byUserTrace(userId: string, trace: string, from: number, to: number, signal: AbortSignal): Promise<LokiEvidence>;
  byHttpFailure?(trace: string, from: number, to: number, signal: AbortSignal): Promise<LokiEvidence>;
  related(candidate: LogTarget, signal: AbortSignal): Promise<LokiEvidence>;
}

export class LokiReader implements MonitoringReader {
  constructor(private readonly settings: DiagnosticSettings, private readonly request = fetch) {}

  async countRequests(route:string,status:number,at:string,signal:AbortSignal) {
    const time=Date.parse(at);
    if (this.settings.environment!=='test' || !/^\/api\/v1\/[A-Za-z0-9_:/.-]{1,140}$/.test(route) ||
      !Number.isInteger(status) || status<100 || status>599 || !/(?:Z|[+-]\d\d:\d\d)$/.test(at) ||
      !Number.isFinite(time) || time<0 || time>Date.now()+600_000) return '没有可用的路由和带时区时间，未查询。';
    const end=Math.min(time+600_000,Date.now()),url=new URL('/loki/api/v1/query',this.settings.lokiOrigin);
    const selector='{env="test",service="huahuo-server",role="api-server"}';
    const filter=' | json r="route", s="statusCode", e="event", environment="env" | __error__="" | environment="test" | e="http.server.completed" | r='+JSON.stringify(route)+' | s='+JSON.stringify(String(status));
    url.searchParams.set('query','sum(count_over_time('+selector+filter+' [20m]))');
    url.searchParams.set('time',String(BigInt(end)*1_000_000n));
    const headers:Record<string,string>={Accept:'application/json'};
    if(this.settings.lokiToken) headers.Authorization='Bearer '+this.settings.lokiToken;
    const result=object(await readJsonResponse(await this.request(url,{method:'GET',redirect:'error',headers,
      signal:AbortSignal.any([signal,AbortSignal.timeout(7000)])}),32768));
    const data=object(result?.data);
    if(result?.status!=='success' || data?.resultType!=='vector' || !Array.isArray(data.result)) throw Error('LOKI_UNAVAILABLE');
    const row=object(data.result[0]);
    const count=data.result.length===0?0:Number(Array.isArray(row?.value)?row.value[1]:NaN);
    if(!Number.isSafeInteger(count)||count<0) throw Error('LOKI_INVALID');
    return '测试 Loki 在 '+new Date(end-1_200_000).toISOString()+' 到 '+new Date(end).toISOString()+' 内记录该路由 HTTP '+status+' 共 '+count+' 次。仅为该窗口全部账号的计数。';
  }

  async related(candidate: LogTarget, signal: AbortSignal): Promise<LokiEvidence> {
    const field = candidate.taskId ? 'taskId' : 'resourceId';
    const id = candidate.taskId ?? candidate.resourceId;
    if (!id || !uuid.test(id)) return { state: 'unscoped', evidence: [] };
    return this.lookup(field, id, candidate.at.getTime() - 120_000, candidate.updatedAt.getTime() + 300_000,
      signal, candidate.traceId ?? undefined);
  }

  async byUserTrace(userId: string, trace: string, from: number, to: number, signal: AbortSignal): Promise<LokiEvidence> {
    if (!uuid.test(userId) || !tracePattern.test(trace)) return { state: 'unscoped', evidence: [] };
    return this.lookup('traceId', trace, from, to, signal, trace, userId);
  }

  async byHttpFailure(trace: string, from: number, to: number, signal: AbortSignal): Promise<LokiEvidence> {
    if (this.settings.environment !== 'test' || !httpTracePattern.test(trace)) return { state: 'unscoped', evidence: [] };
    return this.lookup('traceId', trace, from, to, signal, trace, undefined, true);
  }

  private async lookup(field: 'traceId' | 'taskId' | 'resourceId', id: string, from: number, to: number,
    signal: AbortSignal, trace?: string, userId?: string, httpFailureOnly = false): Promise<LokiEvidence> {
    const env = this.settings.environment === 'production' ? 'prod' : 'test';
    const start = Math.max(0, from);
    const end = Math.min(Date.now() + 300_000, to, start + 86_400_000);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return { state: 'unscoped', evidence: [] };
    const url = new URL('/loki/api/v1/query_range', this.settings.lokiOrigin);
    const selector = httpFailureOnly ? '{env="test",service=~"huahuo-server|huahuo-agent",role=~"api-server|agent"}' :
      userId ? '{env="' + env + '",service=~".+"}' :
      '{env="' + env + '",service="huahuo-server",role=~"api-server|worker|scheduler"}';
    url.searchParams.set('query', selector + ' |= ' + JSON.stringify(id) + ' | json | ' + field + '=' + JSON.stringify(id) +
      (userId ? ' | userId=' + JSON.stringify(userId) : '') +
      (httpFailureOnly ? ' | event="http.server.completed" | statusCode >= 400 | statusCode <= 599 | __error__=""' : ''));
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
        if (!labels || labels.env !== env || typeof labels.service !== 'string' || !Array.isArray(stream?.values)) continue;
        if (httpFailureOnly && !((labels.service === 'huahuo-server' && labels.role === 'api-server') ||
            (labels.service === 'huahuo-agent' && labels.role === 'agent'))) continue;
        if (!httpFailureOnly && !userId && (labels.service !== 'huahuo-server' ||
            typeof labels.role !== 'string' || !roles.has(labels.role))) continue;
        for (const rawValue of stream.values) {
          if (!Array.isArray(rawValue) || typeof rawValue[0] !== 'string' || !/^\d{16,20}$/.test(rawValue[0]) ||
              typeof rawValue[1] !== 'string') continue;
          const time = Number(BigInt(rawValue[0]) / 1_000_000n);
          if (time < start || time > end) continue;
          let row: Record<string, unknown> | undefined;
          try { row = object(JSON.parse(rawValue[1])); } catch { continue; }
          if (!row || row[field] !== id || row.env !== env || row.service !== labels.service || row.role !== labels.role || (userId && row.userId !== userId)) continue;
          if (trace && typeof row.traceId === 'string' && row.traceId !== trace) continue;
          if (httpFailureOnly) {
            const summary = httpFailureSummary(row);
            if (summary) matches.push({ source: 'loki', at: new Date(time).toISOString(), summary });
            continue;
          }
          const summary = (typeof row.event === 'string' && Object.hasOwn(definitions, row.event) ? definitions[row.event] : undefined)
            ?? (typeof row.msg === 'string' && Object.hasOwn(messages, row.msg) ? messages[row.msg] : undefined)
            ?? '已找到该对象的一条关联服务日志';
          const detail = fields(row, ['traceId', 'userId', 'resourceId', 'taskId', 'event', 'step', 'stage', 'outcome', 'step.outcome', 'state', 'errorCode', 'dependency', 'operation', 'statusCode', 'durationMs', 'method', 'retryCount', 'retryAttempt', 'resumeCount']);
          const causes: string[] = [];
          let error = object(row.err);
          for (let depth = 0; error && depth < 4; depth++, error = object(error.cause)) {
            const cause = fields(error, ['type', 'code']);
            if (cause) causes.push(cause);
          }
          const diagnostics = [detail, causes.join(' > '), userId ? rawValue[1] : ''].filter(Boolean).join(' · ');
          matches.push({ source: 'loki', at: new Date(time).toISOString(), summary: summary + (diagnostics ? ' · ' + diagnostics.slice(0, 800) : '') });
        }
      }
      matches.sort((a, b) => b.at.localeCompare(a.at));
      return { state: matches.length ? 'matched' : 'no-match', evidence: matches.slice(0, 6) };
    } catch {
      return { state: 'unavailable', evidence: [] };
    }
  }
}
