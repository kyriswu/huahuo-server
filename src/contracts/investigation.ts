import { Type, type Static } from '@sinclair/typebox';
const uuid = Type.String({ format: 'uuid' }),
  strict = { additionalProperties: false } as const;
export const InvestigationSource = Type.Object(
  {
    kind: Type.Union([Type.Literal('log'), Type.Literal('file'), Type.Literal('image')]),
    id: uuid,
    name: Type.String({ minLength: 1, maxLength: 128 }),
  },
  strict,
);
export type InvestigationSource = Static<typeof InvestigationSource>;
export const ThreadParams = Type.Object({ threadId: uuid }, strict);
export const SendMessage = Type.Object(
  {
    id: uuid,
    question: Type.String({ minLength: 1, maxLength: 1500 }),
    sources: Type.Array(InvestigationSource, { maxItems: 12 }),
  },
  strict,
);
export type SendMessage = Static<typeof SendMessage>;
export const DiagnosticChart = Type.Object({
  kind: Type.Union([Type.Literal('bar'), Type.Literal('line')]),
  title: Type.String({ minLength: 1, maxLength: 100 }),
  context: Type.String({ minLength: 1, maxLength: 180 }),
  unit: Type.String({ maxLength: 12 }),
  points: Type.Array(Type.Object({
    label: Type.String({ minLength: 1, maxLength: 100 }),
    value: Type.Number({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
  }, strict), { minItems: 2, maxItems: 120 }),
}, strict);
export type DiagnosticChart = Static<typeof DiagnosticChart>;
export const ThreadView = Type.Object(
  {
    sources: Type.Array(InvestigationSource),
    turns: Type.Array(
      Type.Object(
        {
          id: uuid,
          question: Type.String(),
          answer: Type.Optional(Type.String()),
          flow: Type.Optional(Type.Array(Type.String({minLength:1,maxLength:80}),{minItems:2,maxItems:5})),
          charts: Type.Optional(Type.Array(DiagnosticChart, { maxItems: 2 })),
          images: Type.Optional(Type.Array(Type.Integer({ minimum: 1, maximum: 12 }), { maxItems: 12 })),
          checks: Type.Optional(Type.Array(Type.String({ maxLength: 40 }), { maxItems: 12 })),
          progress: Type.Optional(Type.String()),
        },
        strict,
      ),
    ),
  },
  strict,
);
export type ThreadView = Static<typeof ThreadView>;
