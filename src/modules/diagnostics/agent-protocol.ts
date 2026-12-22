import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
const strict = { additionalProperties: false } as const;
const repo = Type.Union([Type.Literal('app'), Type.Literal('server')]);
const word = Type.String({ minLength: 1, maxLength: 120 }),
  path = Type.String({ maxLength: 260 });
const material = Type.Integer({ minimum: 1, maximum: 12 }),
  terms = Type.Array(word, { maxItems: 4 });
const call = <N extends string, P extends ReturnType<typeof Type.Object>>(tool: N, args: P) =>
  Type.Object({ tool: Type.Literal(tool), args }, strict);
export const ReadCall = Type.Union([
  call(
    'searchCode',
    Type.Object({ repo, term: word, pathPrefix: path, offset: Type.Integer({ minimum: 0, maximum: 300 }) }, strict),
  ),
  call('readCode', Type.Object({ repo, path, line: Type.Integer({ minimum: 1, maximum: 100000 }) }, strict)),
  call(
    'searchFile',
    Type.Object(
      { material, groups: Type.Array(Type.Array(word, { minItems: 1, maxItems: 6 }), { maxItems: 4 }) },
      strict,
    ),
  ),
  call(
    'queryMetadata',
    Type.Object(
      {
        material: Type.Integer({ minimum: 0, maximum: 12 }),
        table: Type.String({ maxLength: 64 }),
        columns: Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 8 }),
        filters: Type.Array(
          Type.Object(
            {
              column: Type.String({ minLength: 1, maxLength: 64 }),
              value: Type.String({ maxLength: 120 }),
            },
            strict,
          ),
          { maxItems: 4 },
        ),
        count: Type.Boolean(),
      },
      strict,
    ),
  ),
  call(
    'readBusiness',
    Type.Object(
      {
        material,
        terms,
        dataset: Type.Union(
          ['tasks', 'uploads', 'assets', 'transcriptions', 'documents'].map((s) => Type.Literal(s)),
        ),
      },
      strict,
    ),
  ),
  call('readServiceLogs', Type.Object({ material, terms }, strict)),
  call(
    'searchRequests',
    Type.Object(
      {
        route: Type.String({ pattern: '^/api/v1/[A-Za-z0-9_:/.-]{1,140}$' }),
        status: Type.Integer({ minimum: 100, maximum: 599 }),
        at: Type.String({ minLength: 20, maxLength: 35 }),
      },
      strict,
    ),
  ),
]);
export type ReadCall = Static<typeof ReadCall>;
export interface StepRecord {
  tool: string;
  input: string;
  result: string;
}
export interface StepInput {
  draft?: string;
  question: string;
  history: { question: string; answer: string }[];
  materials: string[];
  steps: StepRecord[];
  finishOnly: boolean;
}
const decision = Type.Union([
  Type.Object({ answer: Type.String({ minLength: 1, maxLength: 3500 }) }, strict),
  Type.Object({ calls: Type.Array(ReadCall, { minItems: 1, maxItems: 3 }) }, strict),
]);
export function readDecision(raw: unknown) {
  if (!Value.Check(decision, raw)) throw Error('INVALID_AGENT_DECISION');
  return raw;
}
export function parseImage(raw: unknown) {
  const result = Type.Object(
    {
      observation: Type.String({ minLength: 1, maxLength: 2150 }),
      logHint: Type.Optional(
        Type.Object(
          {
            idPrefix: Type.String({
              pattern: '^[a-fA-F0-9]{8}[a-fA-F0-9-]{0,28}$',
            }),
            date: Type.String({ pattern: '^\\d{4}-\\d{2}-\\d{2}$' }),
          },
          strict,
        ),
      ),
    },
    strict,
  );
  if (!Value.Check(result, raw)) throw Error('INVALID_IMAGE_OBSERVATION');
  return raw;
}
