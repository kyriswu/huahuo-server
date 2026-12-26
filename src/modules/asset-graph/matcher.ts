import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../config/config.js';
import type { Scope } from '../identity/store.js';
import { readJsonResponse, ServiceHttpError } from '../../integrations/http-client.js';
import { traceHeaders } from '../../lib/trace.js';
import { kbImages } from '../../lib/kb-images.js';
import type { GraphMatch } from './candidates.js';

export type SemanticItem = {text: string; evidence: string; extraEvidence?: string[]};
export type DisplayPriority = 1 | 2 | 3;
export type GraphSelection = {assetId: string; displayPriority: DisplayPriority};

export function evidenceSnippets(item: SemanticItem): string[] {
  return [item.evidence, ...(item.extraEvidence ?? [])];
}

export const graphSourceMaxChars = 50_000;
const extractInputBytes = 3_200;
const selectInputBytes = 3_200;
const maxExcerptChars = 120;

export function excerpt(value: string, bytes: number) {
  let used = 0;
  const parts: string[] = [];
  for (const c of value) {
    used += Buffer.byteLength(c);
    if (used > bytes)
      break;
    parts.push(c);
  }
  return parts.join('');
}
type Generate = (body: object, scope: Scope, signal: AbortSignal, essentialOnly?: boolean) => Promise<Record<string, unknown>>;
export class GraphAgentRequestError extends Error {
  constructor(readonly retryable: boolean, options?: ErrorOptions) {
    super(retryable ? 'ASSET_GRAPH_AGENT_UNAVAILABLE' : 'ASSET_GRAPH_AGENT_REJECTED', options);
  }
}
export class GraphInvalidExtractionError extends Error {
  constructor(readonly reason: 'agent_invalid_output' | 'invalid_schema' | 'no_valid_evidence') {
    super('ASSET_GRAPH_INVALID_EXTRACTION');
  }
}
export class GraphInvalidSelectionError extends Error {
  constructor(readonly reason: 'agent_invalid_output' | 'invalid_schema' | 'invalid_indices') {
    super('ASSET_GRAPH_INVALID_SELECTION');
  }
}
export function graphGenerator(config: AppConfig, logger?: FastifyBaseLogger): Generate {
  return async (body, scope, signal, essentialOnly) => {
    if (!config.agentBaseUrl)
      throw new Error('ASSET_GRAPH_AGENT_UNAVAILABLE');
    signal.throwIfAborted();
    const step = 'step' in body && body.step === 'extract' ? 'extract' : 'select';
    const invalidOutput = () => step === 'extract'
      ? new GraphInvalidExtractionError('agent_invalid_output') : new GraphInvalidSelectionError('agent_invalid_output');
    const headers = traceHeaders({ 'content-type': 'application/json', 'x-trace-id': scope.traceId,
      'x-huahuo-user-id': scope.userId, 'x-huahuo-session-id': scope.sessionId, 'x-huahuo-auth-method': scope.authMethod ?? 'bearer' });
    if (essentialOnly) headers.set('x-huahuo-graph-retry', '1');
    const response = await fetch(new URL('/internal/v1/asset-graph', config.agentBaseUrl), {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(35_000)]), headers, body: JSON.stringify(body)
    }).catch((cause: unknown) => {
      signal.throwIfAborted();
      throw new GraphAgentRequestError(true, { cause });
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      if (response.status === 422) throw invalidOutput();
      throw new GraphAgentRequestError(response.status === 408 || response.status === 429 || response.status >= 500,
        {cause: new Error('Graph agent HTTP ' + response.status)});
    }
    let raw: unknown;
    try { raw = await readJsonResponse(response, 8192); }
    catch (cause) {
      signal.throwIfAborted();
      if (cause instanceof ServiceHttpError) throw invalidOutput();
      throw new GraphAgentRequestError(true, { cause });
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw invalidOutput();
    const result = raw as Record<string, unknown>;
    const usage = result.usage as { input?: number; output?: number } | undefined;
    if (logger && usage && typeof usage.input === 'number' && typeof usage.output === 'number'
      && Number.isSafeInteger(usage.input) && Number.isSafeInteger(usage.output) && usage.input > 0 && usage.output >= 0) {
      logger.info({ event: 'asset_graph.model_usage', step, traceId: scope.traceId, inputTokens: usage.input, outputTokens: usage.output }, 'Asset graph usage');
    }
    return result;
  };
}
// Preserve source offsets while leaving embedded resource metadata out of model input.
function maskImages(value: string) {
  let images: ReturnType<typeof kbImages>;
  try {
    images = kbImages(value);
  } catch {
    // A bounded source can end inside its last image tag.
    const lastTag = [...value.matchAll(/<kbimage\b/giu)].at(-1)?.index;
    if (lastTag === undefined) return value;
    const prefix = value.slice(0, lastTag);
    try { images = kbImages(prefix); }
    catch { return ''; }
    value = prefix;
  }
  const parts: string[] = [];
  let start = 0;
  for (const image of images) {
    parts.push(value.slice(start, image.nodeStart), ' '.repeat(image.nodeEnd - image.nodeStart));
    start = image.nodeEnd;
  }
  return parts.join('') + value.slice(start);
}

function samples(value: string) {
  const text = maskImages(value).trim();
  if (!/[\p{L}\p{N}]/u.test(text)) return [];
  if (Buffer.byteLength(text) <= extractInputBytes) return [text];
  const chars = Array.from(text);
  const sections: string[] = [];
  for (let i = 0; i < 4; i++) {
    const from = Math.floor(chars.length * i / 4), to = Math.floor(chars.length * (i + 1) / 4);
    const section = chars.slice(from, to).join('').trimStart();
    const bounded = excerpt(section, 790);
    // When possible end at a complete sentence just before the byte limit.
    const boundary = [...bounded.matchAll(/[。！？.!?；;\n]/gu)].at(-1);
    const end = boundary ? boundary.index + boundary[0].length : 0;
    const complete = end > bounded.length / 2 ? bounded.slice(0, end) : bounded;
    if (complete.trim()) sections.push(complete.trim());
  }
  return sections;
}

export async function extractSemantics(value: string, generate: Generate, scope: Scope, signal: AbortSignal,
  essentialOnly = false): Promise<SemanticItem[]> {
  const sections = samples(value);
  if (!sections.length) return [];
  const input = {step: 'extract', text: sections.join('\n\n')};
  const result = essentialOnly ? await generate(input, scope, signal, true) : await generate(input, scope, signal);
  if (!Array.isArray(result.items)) throw new GraphInvalidExtractionError('invalid_schema');
  const grounded = (raw: unknown) => {
    if (typeof raw !== 'string') return undefined;
    const evidence = raw.trim();
    return /[\p{L}\p{N}]/u.test(evidence) && Array.from(evidence).length <= maxExcerptChars
      && value.includes(evidence) && sections.some(section => section.includes(evidence)) ? evidence : undefined;
  };
  const entries: {item: SemanticItem; extras: unknown[]}[] = [];
  for (const raw of result.items) {
    if (!raw || typeof raw.text !== 'string') continue;
    const text = raw.text.trim(), evidence = grounded(raw.evidence);
    if (!/[\p{L}\p{N}]/u.test(text) || text.length > 256 || !evidence
      || entries.some(entry => entry.item.text === text)) continue;
    entries.push({item: {text, evidence}, extras: Array.isArray(raw.extraEvidence) ? raw.extraEvidence : []});
    if (entries.length === 3) break;
  }
  const seen = new Set(entries.map(entry => entry.item.evidence));
  let remaining = 5 - entries.length;
  const items = entries.map(({item, extras}) => {
    const extraEvidence: string[] = [];
    for (const raw of extras) {
      if (!remaining) break;
      const evidence = grounded(raw);
      if (!evidence || seen.has(evidence)) continue;
      seen.add(evidence);
      extraEvidence.push(evidence);
      remaining -= 1;
    }
    return {...item, ...(extraEvidence.length ? {extraEvidence} : {})};
  });
  if (!items.length && result.items.length) throw new GraphInvalidExtractionError('no_valid_evidence');
  return items;
}

export async function selectCandidates(candidates: readonly GraphMatch[], generate: Generate, scope: Scope, signal: AbortSignal): Promise<GraphSelection[]> {
  const chosenIds: string[] = [];
  const input: Array<{source: string; excerpt: string}> = [];
  for (const candidate of candidates.slice(0, 8)) {
    const row = {source: candidate.source.trim(), excerpt: candidate.excerpt.trim()};
    if (row.source.length < 2 || row.excerpt.length < 2) continue;
    if (Buffer.byteLength(JSON.stringify({candidates: [...input, row]})) > selectInputBytes) continue;
    input.push(row);
    chosenIds.push(candidate.asset_id);
  }
  if (!input.length) return [];
  const result = await generate({step: 'select', candidates: input}, scope, signal);
  if (!Array.isArray(result.selected) || !Array.isArray(result.displayPriorities))
    throw new GraphInvalidSelectionError('invalid_schema');
  if (result.selected.length > 5
    || result.selected.some(i => !Number.isInteger(i) || i < 0 || i >= chosenIds.length)
    || new Set(result.selected).size !== result.selected.length) {
    throw new GraphInvalidSelectionError('invalid_indices');
  }
  const priorities = result.displayPriorities;
  if (priorities.length !== result.selected.length || priorities.some(p => p !== 1 && p !== 2 && p !== 3))
    throw new GraphInvalidSelectionError('invalid_schema');
  return (result.selected as number[]).map((i, index) => ({assetId: chosenIds[i]!, displayPriority: priorities[index] as DisplayPriority}))
    .sort((a, b) => b.displayPriority - a.displayPriority || chosenIds.indexOf(a.assetId) - chosenIds.indexOf(b.assetId));
}
