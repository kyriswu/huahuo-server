import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../config/config.js';
import type { Scope } from '../identity/store.js';
import { readJsonResponse } from '../../integrations/http-client.js';
import { traceHeaders } from '../../lib/trace.js';
import { kbImages } from '../../lib/kb-images.js';
import type { GraphMatch } from './candidates.js';

export type MentionKind = 'entity' | 'concept';
export type GraphMention = {
  kind: MentionKind;
  match_key: string;
  group_key: string;
  excerpt: string;
};

export const graphSourceMaxChars = 50_000;
const extractInputBytes = 3_200;
const selectInputBytes = 3_200;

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
type Generate = (body: object, scope: Scope, signal: AbortSignal) => Promise<Record<string, unknown>>;
export class GraphAgentRequestError extends Error {
  constructor(readonly retryable: boolean, options?: ErrorOptions) {
    super(retryable ? 'ASSET_GRAPH_AGENT_UNAVAILABLE' : 'ASSET_GRAPH_AGENT_REJECTED', options);
  }
}
export class GraphInvalidExtractionError extends Error {
  constructor(options?: ErrorOptions) { super('ASSET_GRAPH_INVALID_EXTRACTION', options); }
}
export function graphGenerator(config: AppConfig, logger?: FastifyBaseLogger): Generate {
  return async (body, scope, signal) => {
    if (!config.agentBaseUrl)
      throw new Error('ASSET_GRAPH_AGENT_UNAVAILABLE');
    const response = await fetch(new URL('/internal/v1/asset-graph', config.agentBaseUrl), {
      method: 'POST', redirect: 'error', signal, headers: traceHeaders({ 'content-type': 'application/json', 'x-trace-id': scope.traceId,
        'x-huahuo-user-id': scope.userId, 'x-huahuo-session-id': scope.sessionId, 'x-huahuo-auth-method': scope.authMethod ?? 'bearer' }), body: JSON.stringify(body)
    }).catch((cause: unknown) => {
      signal.throwIfAborted();
      throw new GraphAgentRequestError(true, { cause });
    });
    if (!response.ok) {
      await response.body?.cancel();
      if ('step' in body && body.step === 'extract' && response.status === 422)
        throw new GraphInvalidExtractionError();
      throw new GraphAgentRequestError(response.status === 408 || response.status === 429 || response.status >= 500);
    }
    const result = await readJsonResponse(response, 8192) as Record<string, unknown>;
    const usage = result.usage as { input?: number; output?: number } | undefined;
    if (logger && usage && typeof usage.input === 'number' && typeof usage.output === 'number'
      && Number.isSafeInteger(usage.input) && Number.isSafeInteger(usage.output) && usage.input > 0 && usage.output >= 0) {
      const step = 'step' in body && body.step === 'extract' ? 'extract' : 'select';
      logger.info({ event: 'asset_graph.model_usage', step, inputTokens: usage.input, outputTokens: usage.output }, 'Asset graph usage');
    }
    return result;
  };
}
function matchKey(term: string) {
  return term.normalize('NFC')
    .replace(/[\uFF01-\uFF5E]/gu, char => String.fromCharCode(char.charCodeAt(0) - 0xfee0))
    .replace(/\s+/gu, ' ').trim();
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

type ExtractedMention = {kind: MentionKind; term: string; excerpt: string; aliases?: string[]};
function validMention(value: unknown): value is ExtractedMention {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<ExtractedMention>;
  return (item.kind === 'entity' || item.kind === 'concept')
    && typeof item.term === 'string' && item.term.length >= 1 && item.term.length <= 48
    && typeof item.excerpt === 'string' && item.excerpt.length >= 2 && item.excerpt.length <= 120
    && (item.aliases === undefined || Array.isArray(item.aliases) && item.aliases.length <= 3
      && item.aliases.every(alias => typeof alias === 'string' && alias.length >= 1 && alias.length <= 48));
}

export async function extractMentions(value: string, generate: Generate, scope: Scope, signal: AbortSignal): Promise<GraphMention[]> {
  const sections = samples(value);
  if (!sections.length) return [];
  const result = await generate({step: 'extract', text: sections.join('\n\n')}, scope, signal);
  if (!Array.isArray(result.mentions) || result.mentions.length > 8 || !result.mentions.every(validMention)
    || result.mentions.reduce((n, item) => n + 1 + (item.aliases?.length ?? 0), 0) > 8) {
    throw new GraphInvalidExtractionError({cause: new Error('ASSET_GRAPH_INVALID_MENTIONS')});
  }
  const mentions = new Map<string, GraphMention>();
  for (const item of result.mentions) {
    const term = item.term.trim(), evidence = item.excerpt.trim();
    const group = matchKey(term);
    if (!term || !group || !/[\p{L}\p{N}]/u.test(term) || !evidence.includes(term)
      || !sections.some(section => section.includes(evidence))) continue;
    if (!value.includes(evidence) || Array.from(evidence).length < 2) continue;
    for (const raw of [term, ...(item.aliases ?? [])]) {
      const alias = raw.trim(), key = matchKey(alias);
      if (!key || !/[\p{L}\p{N}]/u.test(alias) || !evidence.includes(alias)) continue;
      const id = item.kind + '\0' + key;
      if (!mentions.has(id)) mentions.set(id, {
        kind: item.kind, match_key: key, group_key: group, excerpt: evidence,
      });
    }
  }
  if (result.mentions.length && !mentions.size) {
    throw new GraphInvalidExtractionError({cause: new Error('ASSET_GRAPH_UNGROUNDED_MENTIONS')});
  }
  return [...mentions.values()];
}

export async function selectCandidates(candidates: readonly GraphMatch[], generate: Generate, scope: Scope, signal: AbortSignal) {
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
  if (!Array.isArray(result.selected) || result.selected.length > 5
    || result.selected.some(i => !Number.isInteger(i) || i < 0 || i >= chosenIds.length)
    || new Set(result.selected).size !== result.selected.length) {
    throw new GraphAgentRequestError(true, {cause: new Error('ASSET_GRAPH_INVALID_SELECTION')});
  }
  return (result.selected as number[]).map(i => chosenIds[i]!);
}
