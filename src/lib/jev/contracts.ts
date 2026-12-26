import { isProxy } from 'node:util/types';
import { Type } from '@sinclair/typebox';
import { TypeCompiler } from '@sinclair/typebox/compiler';

const errors = {
  JEV_INPUT_INVALID: 400, JEV_INPUT_TOO_LARGE: 413,
  JEV_RATE_LIMITED: 429, JEV_CANCELLED: 499,
  JEV_RESPONSE_INVALID: 502, JEV_PROVIDER_ERROR: 502, JEV_NETWORK_ERROR: 502,
  JEV_OVERLOADED: 503, JEV_NOT_CONFIGURED: 503,
  JEV_PROVIDER_AUTH_FAILED: 503, JEV_PROVIDER_PAYMENT_REQUIRED: 503,
  JEV_UPSTREAM_UNAVAILABLE: 502, JEV_TIMEOUT: 504,
};
export class JevError extends Error {
  readonly statusCode: number;
  readonly retryable: boolean;
  constructor(readonly code: keyof typeof errors, readonly retryAfterMs?: number) {
    super(code);
    this.name = 'JevError';
    this.statusCode = errors[code];
    this.retryable = code === 'JEV_RATE_LIMITED' || code === 'JEV_OVERLOADED' || code === 'JEV_UPSTREAM_UNAVAILABLE';
  }
}

type Json = string | number | boolean | null | readonly Json[] | { readonly [key: string]: Json };
type Question = { instructions: string } & (
  | { type: 'noul'; criteria?: Readonly<{ true: string; false: string }> }
  | { type: 'choice'; criteria: Readonly<Record<string, string>> }
  | { type: 'score'; criteria: readonly string[] }
);
export type Questions = Readonly<Record<string, Question>>;
export interface JevInput<Q extends Questions = Questions> {
  state: Exclude<Json, number | boolean | null>;
  questions: Q;
}
type Distribution<K extends string> = { probabilities: Record<K, number>; confidence: number };
type AnswerFor<T extends Question> =
  T extends { type: 'choice'; criteria: infer C }
    ? Distribution<keyof C & string> & { type: 'choice'; choice: keyof C & string }
    : T extends { type: 'score' }
      ? { type: 'score'; score: number; confidence: number; legend: Record<string, string>; probabilities?: Record<string, number> }
      : { type: 'noul'; noul: number };
export interface JevResult<Q extends Questions = Questions> {
  model: string;
  answers: { [K in keyof Q]: AnswerFor<Q[K]> };
  usage: { inputTokens: number; outputTokens: number };
}
export interface JevOptions { signal?: AbortSignal; timeoutMs?: number }
export const requestLimit = 256 * 1024;
export const questionLimit = 32;
const strict = { additionalProperties: false };
const name = Type.String({ pattern: '^(?!constructor$|prototype$|__proto__$)[a-zA-Z][a-zA-Z0-9_-]{0,63}$' });
const text = Type.String({ pattern: '\\S' });
const question = Type.Union([
  Type.Object({ type: Type.Literal('noul'), instructions: text,
    criteria: Type.Optional(Type.Object({ true: text, false: text }, strict)) }, strict),
  Type.Object({ type: Type.Literal('choice'), instructions: text,
    criteria: Type.Record(name, text, { ...strict, minProperties: 2, maxProperties: 255 }) }, strict),
  Type.Object({ type: Type.Literal('score'), instructions: text,
    criteria: Type.Array(text, { minItems: 2, maxItems: 10 }) }, strict),
]);
export const jevBody = Type.Object({
  state: Type.Union([text, Type.Array(Type.Unknown()), Type.Record(Type.String(), Type.Unknown())]),
  questions: Type.Record(name, question, { ...strict, minProperties: 1, maxProperties: questionLimit }),
}, strict);
const validator = TypeCompiler.Compile(jevBody);
export const validBody = (value: unknown) => validator.Check(value);

// Copy data properties once. Never invoke accessors, iterators or toJSON from the caller.
function snapshotJson(value: unknown, depth: number, budget: { remaining: number }): Json {
  budget.remaining -= typeof value === 'string' ? value.length + 1 : 1;
  if (budget.remaining < 0) throw new JevError('JEV_INPUT_TOO_LARGE');
  if (depth > 16) throw new JevError('JEV_INPUT_INVALID');
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'object' || isProxy(value)) throw new JevError('JEV_INPUT_INVALID');
  const read = (key: string) => {
    const prop = Object.getOwnPropertyDescriptor(value, key);
    if (!prop?.enumerable || !('value' in prop)) throw new JevError('JEV_INPUT_INVALID');
    return snapshotJson(prop.value, depth + 1, budget);
  };
  if (Array.isArray(value)) {
    if (value.length > budget.remaining) throw new JevError('JEV_INPUT_TOO_LARGE');
    if (Object.keys(value).length !== value.length) throw new JevError('JEV_INPUT_INVALID');
    return Array.from({ length: value.length }, (_, i) => read(String(i)));
  }
  if (![null, Object.prototype].includes(Object.getPrototypeOf(value))) throw new JevError('JEV_INPUT_INVALID');
  const copy: Record<string, Json> = Object.create(null);
  for (const key of Object.keys(value)) {
    if (['__proto__', 'constructor', 'prototype'].includes(key)) throw new JevError('JEV_INPUT_INVALID');
    budget.remaining -= key.length;
    copy[key] = read(key);
  }
  return copy;
}

export function prepare(input: unknown, model: string) {
  const snapshot: unknown = snapshotJson(input, 0, { remaining: requestLimit });
  if (!validator.Check(snapshot)) throw new JevError('JEV_INPUT_INVALID');
  const body = JSON.stringify({ model, state: snapshot.state, questions: snapshot.questions });
  if (Buffer.byteLength(body) > requestLimit) throw new JevError('JEV_INPUT_TOO_LARGE');
  return { body, questions: snapshot.questions as Questions };
}

type Dict = Record<string, unknown>;
function check(condition: unknown): asserts condition {
  if (!condition) throw new JevError('JEV_RESPONSE_INVALID');
}
function record(value: unknown): Dict {
  check(value && typeof value === 'object' && !Array.isArray(value));
  return value as Dict;
}
function probability(value: unknown): number {
  check(typeof value === 'number' && value >= 0 && value <= 1);
  return value;
}
function count(value: unknown): number {
  check(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
  return value;
}
function distribution(raw: unknown, keys: string[]) {
  const dist = record(raw);
  check(keys.length === Object.keys(dist).length);
  const probabilities = Object.fromEntries(keys.map(k => [k, probability(dist[k])]));
  check(Math.abs(Object.values(probabilities).reduce((sum, p) => sum + p, 0) - 1) <= 0.001);
  return probabilities;
}
function answer(q: Question, raw: unknown, allowCompactScore: boolean): AnswerFor<Question> {
  const a = record(raw);
  check(a.type === q.type);
  if (q.type === 'noul') return { type: 'noul', noul: probability(a.noul) };
  const keys = Object.keys(q.criteria);
  const confidence = probability(a.confidence);
  if (q.type === 'choice') {
    const probabilities = distribution(a.probabilities, keys);
    check(typeof a.choice === 'string' && Object.hasOwn(q.criteria, a.choice));
    check(probabilities[a.choice] === Math.max(...Object.values(probabilities)));
    return { type: 'choice', choice: a.choice, confidence, probabilities };
  }
  check(typeof a.score === 'number' && a.score >= 0 && a.score <= keys.length - 1);
  if (!allowCompactScore || a.legend !== undefined) {
    const legend = record(a.legend);
    check(Object.keys(legend).length === keys.length && q.criteria.every((label, i) => legend[i] === label));
  }
  const probabilities = allowCompactScore && a.probabilities === undefined ? undefined : distribution(a.probabilities, keys);
  // JevModel documents score responses containing only score and confidence.
  // The supplied criteria determine the legend; a missing distribution cannot be reconstructed.
  return { type: 'score', score: a.score, confidence, legend: Object.fromEntries(q.criteria.entries()),
    ...(probabilities ? { probabilities } : {}) };
}

export function parseResult(raw: unknown, questions: Questions, model: string, allowCompactScore = false): JevResult {
  const data = record(raw), answers = record(data.answers), usage = record(data.usage);
  const inputTokens = count(usage.input_tokens), outputTokens = count(usage.output_tokens);
  check(Number.isSafeInteger(inputTokens + outputTokens));
  check(data.model === model && Object.keys(questions).length === Object.keys(answers).length);
  return {
    model,
    answers: Object.fromEntries(Object.entries(questions).map(([key, q]) => [key, answer(q, answers[key], allowCompactScore)])),
    usage: { inputTokens, outputTokens },
  };
}
