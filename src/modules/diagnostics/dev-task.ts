import { createHash, createHmac } from 'node:crypto';
import type { AdminScope } from '../admin/service.js';
import { DomainError } from '../../lib/domain-error.js';
import { redact } from './log-text.js';
import { readJsonResponse } from './remote.js';
import type { DiagnosticSettings } from './config.js';
import type { ThreadView } from '../../contracts/investigation.js';

const path = '/api/harness/v1/dev/diagnostics';
const hash = (text: string) => createHash('sha256').update(text).digest('hex');

export function devTarget(settings: DiagnosticSettings | undefined, scope: AdminScope, env = process.env) {
  const key = env.HARNESS_DEV_SIGNING_KEY;
  const raw = env.DIAGNOSTICS_DEV_ORIGIN;
  if (settings?.environment !== 'test' || !scope.feishuSubject || !key || !/^\S{32,256}$/.test(key)
      || key === settings.signingKey || !raw) return;
  const origin = URL.parse(raw);
  if (!origin || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash
      || !(origin.protocol === 'https:' || (origin.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname)))) return;
  const serviceOrigin = env.DIAGNOSTICS_DEV_SERVICE_ORIGIN;
  if (serviceOrigin && serviceOrigin !== 'http://huahuo-harness.ns-applications.svc.cluster.local:4111') return;
  return { key, origin: origin.origin, serviceOrigin: serviceOrigin || origin.origin, owner: hash(scope.feishuSubject) };
}

type Turn = ThreadView['turns'][number];

export function taskForTurn(owner: string, threadId: string, turn: Turn, tools: string[]) {
  if (!turn.answer || turn.progress || turn.answer === '已停止。' || turn.answer === '当前会话的读取权限已失效。')
    throw new DomainError(409, 'DIAGNOSTICS_TURN_UNAVAILABLE');
  // Keep only short, redacted excerpts. Never forward attachments, tool input or results.
  const excerpt = (text: string, limit: number) => text.split(/\r?\n/).map(redact).join(' ')
    .replace(/\b(?:deviceId|accountId|fileName|filePath|payload|transcript|requestBody|responseBody)\s*[:=]\s*\S+/gi, '[已隐藏]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[已隐藏]').slice(0, limit).trim();
  const question = excerpt(turn.question, 500);
  const answer = excerpt(turn.answer, 1500);
  const source = hash([owner, threadId, turn.id].join('/'));
  const repositories = ['server'];
  if (/录音卡|蓝牙|客户端|手机|\bApp\b|Flutter/i.test(question + answer)) repositories.unshift('app');
  if (/转写|FunASR/i.test(question + answer)) repositories.push('funasr');
  return {
    owner, source, environment: 'test',
    title: question.slice(0, 160) || '排障跟进',
    summary: ['问题', question, '排障结论', answer].join('\n'),
    repositories,
    acceptance: ['在测试环境复现问题，记录操作和实际结果', '对照原始问题复核修复结果并保留回归证据'],
    evidenceRefs: tools.slice(0, 20).map((tool, index) => hash([source, index, tool].join('/'))),
  };
}

export async function sendDevTask(target: NonNullable<ReturnType<typeof devTarget>>, payload: ReturnType<typeof taskForTurn>, signal: AbortSignal) {
  const body = JSON.stringify(payload);
  const timestamp = String(Date.now());
  const signature = createHmac('sha256', target.key).update(['POST', path, timestamp, hash(body)].join('\n')).digest('hex');
  try {
    const response = await fetch(target.serviceOrigin + path, {
      method: 'POST', body, signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]), redirect: 'error',
      headers: { 'Content-Type': 'application/json', 'x-dev-timestamp': timestamp, 'x-dev-signature': signature },
    });
    const data = await readJsonResponse(response, 1024);
    const taskId = (data as { taskId?: unknown })?.taskId;
    if (typeof taskId !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(taskId))
      throw new Error('INVALID_TASK_ID');
    return { taskId, url: target.origin + '/admin#dev/' + taskId };
  } catch {
    throw new DomainError(503, 'DIAGNOSTICS_DEV_UNAVAILABLE');
  }
}
