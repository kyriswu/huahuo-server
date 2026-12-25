import { readDecision, parseImage, type ReadCall, type StepInput } from './agent-protocol.js';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { DomainError } from '../../lib/domain-error.js';
import type { DiagnosticReport, DiagnosticScenario } from '../../contracts/diagnostics.js';
import type { DiagnosticSettings } from './config.js';

export type Focus = 'status' | 'cause' | 'advice' | 'evidence' | 'reply' | 'action';
export interface Plan { scenario: DiagnosticScenario; focus: Focus }
export type Clue = 'upload' | 'transcription' | 'document' | 'microphone';
export type ClientIssue = 'upload-timeout' | 'microphone-denied' | 'network-error' | 'other-error' | 'none';
export type LokiState = 'matched' | 'no-match' | 'unavailable' | 'unscoped';
export type ResourceState = 'linked-ready' | 'ready' | 'unknown';
export type Finding = 'choose-scenario' | 'choose-target' | 'no-match' | 'local-only' | 'read-only' |
  'unavailable' | 'upload-ready' | 'upload-unlinked' | 'upload-unknown' | 'processing' | 'completed' |
  'failed-compute-wait' | 'failed-parser-queue' | 'failed-parser-start' | 'failed' | 'cancelled' | 'unknown-status';

export interface PlanInput { question: string; previous: DiagnosticScenario; clues: Clue[] }
export interface ReportInput extends Plan {
  finding: Finding; resource: ResourceState; clientIssue: ClientIssue; loki: LokiState; truncated: boolean;
}
export interface SearchInput { question: string; history: { question: string; answer: string }[] }
export interface ChatInput extends SearchInput { facts: string[] }
export interface DiagnosticComposer {
  search(data: SearchInput, signal: AbortSignal): Promise<string[][]>;
  chat(data: ChatInput, signal: AbortSignal): Promise<string>;
}
interface LegacyComposer {
  plan(data: PlanInput, signal: AbortSignal): Promise<Plan>;
  report(data: ReportInput, signal: AbortSignal): Promise<DiagnosticReport>;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

export async function readJsonResponse(response: Response, maxBytes: number): Promise<unknown> {
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new Error('DIAGNOSTICS_REMOTE_STATUS');
  }
  const reader = response.body.getReader();
  const buffers: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error('DIAGNOSTICS_REMOTE_TOO_LARGE');
      buffers.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(buffers, size).toString('utf8'));
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

const scenarios = ['upload', 'transcription', 'document', 'unknown'];
const focuses = ['status', 'cause', 'advice', 'evidence', 'reply', 'action'];
const confidence = ['confirmed', 'partial', 'needs-info'];
const isOneOf = (value: unknown, allowed: readonly string[]): value is string => typeof value === 'string' && allowed.includes(value);

export class HarnessComposer implements DiagnosticComposer, LegacyComposer {
  constructor(private readonly settings: DiagnosticSettings, private readonly request = fetch) {}

  private async send(route: 'web' | 'evidence' | 'step' | 'image' | 'plan' | 'report' | 'chat' | 'search', payload: unknown, signal: AbortSignal) {
    const path = '/v1/diagnostics/' + route;
    const body = JSON.stringify(payload);
    const timestamp = String(Date.now()), nonce = randomBytes(16).toString('hex');
    const { environment, signingKey, harnessOrigin } = this.settings;
    const signature = createHmac('sha256', signingKey)
      .update(['POST', path, environment, timestamp, nonce, createHash('sha256').update(body).digest('hex')].join('\n')).digest('hex');
    try {
      return await readJsonResponse(await this.request(harnessOrigin + path, {
        method: 'POST', body, redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(route === 'step' || route === 'image' ? 58_000 : route === 'web' ? 47_000 : route === 'chat' ? 25_000 : 9000)]),
        headers: {
          'Content-Type': 'application/json', 'x-diagnostics-environment': environment,
          'x-diagnostics-timestamp': timestamp, 'x-diagnostics-nonce': nonce, 'x-diagnostics-signature': signature,
        },
      }), route==='web'?32_768:16_384);
    } catch {
      throw new DomainError(503, 'DIAGNOSTICS_HARNESS_UNAVAILABLE');
    }
  }

  async step(payload: StepInput, signal:AbortSignal): Promise<ReturnType<typeof readDecision>> {
    try { return readDecision(await this.send('step',payload,signal)); }
    catch (error) {
      signal.throwIfAborted();
      if (payload.evidenceTools) {
        const { evidenceTools, ...compatible } = payload;
        void evidenceTools;
        return this.step(compatible, signal);
      }
      if (payload.webTools || payload.runtimeTools) {
        const { webTools, runtimeTools, ...compatible } = payload;
        void webTools; void runtimeTools;
        try { return readDecision(await this.send('step',compatible,signal)); }
        catch { signal.throwIfAborted(); }
      }
      if (!payload.codeGraph && !payload.visualAnswer) throw error;
      const { codeGraph, visualAnswer, webTools, runtimeTools, ...legacy } = payload;
      void codeGraph; void visualAnswer; void webTools; void runtimeTools;
      return readDecision(await this.send('step',legacy,signal));
    }
  }
  async evidence(payload: { code: string; rows: object[] }, signal: AbortSignal) {
    const data = object(await this.send('evidence', payload, signal));
    if (typeof data?.result !== 'string' || data.result.length > 3900)
      throw new DomainError(503, 'DIAGNOSTICS_HARNESS_INVALID');
    return data.result;
  }

  async web(call: Extract<ReadCall,{tool:'onlineSearch'|'urlFetch'}>, signal:AbortSignal) {
    const payload = object(await this.send('web', call, signal));
    if (typeof payload?.result !== 'string' || payload.result.length > 5500)
      throw new DomainError(503, 'DIAGNOSTICS_HARNESS_INVALID');
    return payload.result;
  }

  async image(data:string,mime:'image/png'|'image/jpeg',focus:string,signal:AbortSignal) {
    try {
      return parseImage(await this.send('image',{data,mime,focus,includeLogHint:true},signal));
    } catch {
      signal.throwIfAborted();
      return parseImage(await this.send('image',{data,mime,focus},signal));
    }
  }

  async search(payload: SearchInput, signal: AbortSignal): Promise<string[][]> {
    const result = object(await this.send('search', payload, signal));
    const groups = result?.groups;
    if (!Array.isArray(groups) || groups.length > 4 || !groups.every(group => Array.isArray(group) && group.length > 0 &&
        group.length <= 8 && group.every(s => typeof s === 'string' && s.length >= 2 && s.length <= 80))) return [];
    return groups as string[][];
  }

  async chat(payload: ChatInput, signal: AbortSignal): Promise<string> {
    const result = object(await this.send('chat', payload, signal));
    if (!result || typeof result.answer !== 'string' || !result.answer.trim() || result.answer.length > 1800)
      throw new DomainError(503, 'DIAGNOSTICS_HARNESS_INVALID');
    return result.answer;
  }

  async plan(payload: PlanInput, signal: AbortSignal): Promise<Plan> {
    const result = object(await this.send('plan', payload, signal));
    if (!result || Object.keys(result).length !== 2 || !isOneOf(result.scenario, scenarios) || !isOneOf(result.focus, focuses))
      throw new DomainError(503, 'DIAGNOSTICS_HARNESS_INVALID');
    return { scenario: result.scenario as DiagnosticScenario, focus: result.focus as Focus };
  }

  async report(payload: ReportInput, signal: AbortSignal): Promise<DiagnosticReport> {
    const result = object(await this.send('report', payload, signal));
    const fields = ['title', 'explanation', 'customerReply', 'nextStep'] as const;
    if (!result || Object.keys(result).length !== 5 || !isOneOf(result.confidence, confidence) ||
        fields.some(field => typeof result[field] !== 'string' || result[field].length > 800))
      throw new DomainError(503, 'DIAGNOSTICS_HARNESS_INVALID');
    return { confidence: result.confidence as DiagnosticReport['confidence'],
      title: result.title as string, explanation: result.explanation as string,
      customerReply: result.customerReply as string, nextStep: result.nextStep as string };
  }
}
