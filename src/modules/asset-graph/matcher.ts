import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../config/config.js';
import type { Scope } from '../identity/store.js';
import { readJsonResponse, ServiceHttpError } from '../../integrations/http-client.js';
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

export type GraphExtraction = {mentions: GraphMention[]; evidence: string | null};

export const graphSourceMaxChars = 50_000;
const extractInputBytes = 3_200;
const selectInputBytes = 3_200;
const maxTerms = 8;
const maxDerivedTerms = 2;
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
  constructor(readonly reason: 'agent_invalid_output' | 'invalid_schema' | 'no_valid_terms') {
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
      throw new GraphAgentRequestError(response.status === 408 || response.status === 429 || response.status >= 500);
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

type ExtractedMention = {kind: MentionKind; term: string; anchor?: unknown; aliases?: unknown};
function validTerm(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length >= 1 && value.trim().length <= 48
    && /[\p{L}\p{N}]/u.test(value);
}
function validMention(value: unknown): value is ExtractedMention {
  if (!value || typeof value !== 'object') return false;
  const item = value as Partial<ExtractedMention>;
  return (item.kind === 'entity' || item.kind === 'concept') && validTerm(item.term);
}

// Select evidence from the sampled source itself. The optional model anchor only
// helps locate the most meaningful occurrence; a mistyped anchor cannot lose a term.
function sourceExcerpt(value: string, sections: readonly string[], term: string, hint: unknown) {
  if (sections.length === 1 && sections[0]!.length <= maxExcerptChars
    && Array.from(sections[0]!).length >= 2 && sections[0]!.includes(term) && value.includes(sections[0]!)) return sections[0]!;
  const anchor = typeof hint === 'string' && hint.length <= maxExcerptChars && hint.includes(term)
    && sections.some(section => section.includes(hint)) ? hint : '';
  let best: {text: string; score: number} | undefined;
  for (const section of sections) {
    // Resource tags were masked with spaces; evidence must not cross a masked tag.
    for (const text of section.split(/ {8,}/u)) {
      const boundaries = [...text.matchAll(/[。！？.!?；;\n]/gu)].map(match => match.index + match[0].length);
      for (let at = text.indexOf(term); at !== -1; at = text.indexOf(term, at + term.length)) {
        const wordEnd = at + term.length;
        const lineStart = text.lastIndexOf('\n', at - 1) + 1;
        const heading = /^ {0,3}#{1,6}\s/u.test(text.slice(lineStart));
        const sentenceStart = boundaries.findLast(end => end <= at) ?? 0;
        const sentenceEnd = boundaries.find(end => end >= wordEnd) ?? text.length;
        let start = heading ? lineStart : sentenceStart;
        if (sentenceEnd - start > maxExcerptChars)
          start = Math.max(start, at - 40);
        // Avoid splitting a surrogate pair at either end of a bounded excerpt.
        if (start > 0 && /[\uDC00-\uDFFF]/u.test(text.charAt(start))) start--;
        const limit = Math.min(text.length, start + maxExcerptChars);
        let end = Math.min(sentenceEnd, limit);
        // A title alone or a short sentence may lack the event, stance or mechanism.
        // Include the next complete sentence when it fits, especially under a heading.
        if (heading || end - start < 55) {
          const following = boundaries.find(candidate => candidate > sentenceEnd && text.slice(sentenceEnd, candidate).trim().length >= 2);
          if (following !== undefined && following <= limit) end = following;
          else if (heading) end = limit;
        }
        const evidence = text.slice(start, end).replace(/[\uD800-\uDBFF]$/u, '').trim();
        if (Array.from(evidence).length < 2 || !evidence.includes(term) || !value.includes(evidence)) continue;
        // Prefer an actual body occurrence, then a verified anchor within it.
        const score = (heading ? 0 : 2) + Number(!!anchor && evidence.includes(anchor));
        if (!best || score > best.score) best = {text: evidence, score};
        if (score === 3 || (!anchor && score === 2)) return evidence;
      }
    }
  }
  return best?.text;
}

export async function extractMentions(value: string, generate: Generate, scope: Scope, signal: AbortSignal,
  essentialOnly = false): Promise<GraphExtraction> {
  const sections = samples(value);
  if (!sections.length) return {mentions: [], evidence: null};
  const input = {step: 'extract', text: sections.join('\n\n')};
  const result = essentialOnly ? await generate(input, scope, signal, true) : await generate(input, scope, signal);
  if (!Array.isArray(result.mentions))
    throw new GraphInvalidExtractionError('invalid_schema');
  const limit = essentialOnly ? 3 : maxTerms;
  const mentions = new Map<string, GraphMention>();
  const aliasGroups: {mention: GraphMention; aliases: unknown[]}[] = [];
  for (const item of result.mentions) {
    if (mentions.size >= limit) break;
    if (!validMention(item)) continue;
    const term = item.term.trim();
    const group = matchKey(term);
    const id = item.kind + '\0' + group;
    if (!group || mentions.has(id)) continue;
    const evidence = sourceExcerpt(value, sections, term, item.anchor);
    if (!evidence) continue;
    const mention = {kind: item.kind, match_key: group, group_key: group, excerpt: evidence};
    mentions.set(id, mention);
    if (Array.isArray(item.aliases)) aliasGroups.push({mention, aliases: item.aliases});
  }
  if (result.mentions.length && !mentions.size)
    throw new GraphInvalidExtractionError('no_valid_terms');
  const originals = [...mentions.values()];
  // Primary terms take priority over aliases sharing the same record budget.
  for (const {mention, aliases} of aliasGroups) {
    let accepted = 0;
    for (const raw of aliases) {
      if (mentions.size >= limit || accepted >= 3) break;
      if (!validTerm(raw) || !mention.excerpt.includes(raw.trim())) continue;
      const key = matchKey(raw.trim()), id = mention.kind + '\0' + key;
      if (!key || mentions.has(id)) continue;
      mentions.set(id, {...mention, match_key: key});
      accepted++;
    }
  }
  // A tiny concept-only expansion improves recall without broad substring queries.
  // These keys share their original group and always require contextual review.
  let derived = 0;
  for (const mention of originals) {
    if (derived >= maxDerivedTerms) break;
    if (mention.kind !== 'concept') continue;
    const key = mention.match_key.replace(/(?:机制|理论|现象|概念)$/u, '');
    const id = mention.kind + '\0' + key;
    if (key === mention.match_key || !/^\p{Script=Han}{3,}$/u.test(key) || mentions.has(id)) continue;
    mentions.set(id, {...mention, match_key: key});
    derived++;
  }
  let evidence: string | null = null;
  if (mentions.size) {
    const short = sections.length === 1 && sections[0]!.length <= maxExcerptChars
      && value.includes(sections[0]!) ? sections[0]! : null;
    const hint = typeof result.evidence === 'string' ? result.evidence.trim() : '';
    const grounded = Array.from(hint).length >= 2 && hint.length <= maxExcerptChars && /[\p{L}\p{N}]/u.test(hint)
      && sections.some(section => section.includes(hint)) && value.includes(hint);
    evidence = short ?? (grounded ? hint : originals[0]!.excerpt);
  }
  return {mentions: [...mentions.values()], evidence};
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
  if (!Array.isArray(result.selected)) throw new GraphInvalidSelectionError('invalid_schema');
  if (result.selected.length > 5
    || result.selected.some(i => !Number.isInteger(i) || i < 0 || i >= chosenIds.length)
    || new Set(result.selected).size !== result.selected.length) {
    throw new GraphInvalidSelectionError('invalid_indices');
  }
  return (result.selected as number[]).map(i => chosenIds[i]!);
}
