import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { Strict } from '../identity/schemas.js';
import { MaxOutputChars } from '../ai-templates/model.js';
import { parseMarkdownReport } from './markdown-report.js';
import type { Snapshot } from './questionnaire.js';

export const schemaVersion = 'v1';
const text = Type.String({ pattern: '^(?![\\s\\S]*\\u0000)(?=[\\s\\S]*\\S)' });
const sourceAnswerIds = Type.Array(Type.String(), { minItems: 1, uniqueItems: true });
const field = Type.Object({ value: text, sourceAnswerIds }, Strict);
const single = Type.Union([field, Type.Null()]);
const list = Type.Array(field);
const topic = Type.Object({ title: text, angle: text, sourceAnswerIds }, Strict);
const structuredSchema = Type.Object({
  facts: Type.Object({
    industry: single, productsOrServices: list, customerRegions: list, servedAudiences: list,
    intendedAudiences: list, intendedContentDirections: list, strengths: list, interests: list,
    readingHabits: list, workHistory: list, educationMajor: single,
  }, Strict),
  recommendations: Type.Object({
    targetAudiences: list, contentDirections: list, firstTopic: Type.Union([topic, Type.Null()]),
  }, Strict),
}, Strict);
export const resultSchema = Type.Object({
  ...structuredSchema.properties,
  markdown: Type.Optional(Type.String({ minLength: 1, maxLength: MaxOutputChars })),
}, Strict);
export type PositioningResult = Static<typeof resultSchema>;

export function parseResult(raw: string, input: Snapshot): PositioningResult | null {
  if (!raw.trim() || raw.length > MaxOutputChars || raw.includes('\0') || /\p{Surrogate}/u.test(raw)) return null;
  if (!raw.trimStart().startsWith('{')) return parseMarkdownReport(raw, input);
  let result: unknown;
  try { result = JSON.parse(raw); } catch { return null; }
  // A JSON response must satisfy the original contract. Only the Markdown parser sets markdown.
  if (!Value.Check(structuredSchema, result)) return null;
  const ids = new Set(input.answers.map(a => a.answerId));
  for (const field of [...Object.values(result.facts), ...Object.values(result.recommendations)]) {
    for (const item of Array.isArray(field) ? field : [field]) {
      if (item && (!item.sourceAnswerIds.every(id => ids.has(id)) ||
          Object.values(item).some(v => typeof v === 'string' && /\p{Surrogate}/u.test(v)))) return null;
    }
  }
  return result;
}
