import { Type, type Static } from '@sinclair/typebox';

export const DiagnosticScenario = Type.Union([
  Type.Literal('upload'), Type.Literal('transcription'), Type.Literal('document'), Type.Literal('unknown'),
]);
export type DiagnosticScenario = Static<typeof DiagnosticScenario>;
const strict = { additionalProperties: false } as const;
const uuid = Type.String({ format: 'uuid' });

export const DiagnosticTurn = Type.Object({
  logId: Type.Optional(uuid),
  attachmentId: Type.Optional(uuid),
  question: Type.String({ minLength: 1, maxLength: 1500 }),
  history: Type.Optional(Type.Array(Type.Object({
    question: Type.String({ maxLength: 1500 }), answer: Type.String({ maxLength: 1500 }),
  }, strict), { maxItems: 4 })),
  previous: Type.Optional(DiagnosticScenario),
  choice: Type.Optional(Type.String({ pattern: '^[a-f0-9]{64}$' })),
}, strict);
export type DiagnosticTurn = Static<typeof DiagnosticTurn>;

export const DiagnosticConfigView = Type.Object({
  devTasks: Type.Optional(Type.Boolean()),
  enabled: Type.Boolean(), environment: Type.Union([Type.Literal('test'), Type.Literal('production'), Type.Literal('development')]),
}, strict);
export type DiagnosticConfigView = Static<typeof DiagnosticConfigView>;

const Evidence = Type.Object({
  source: Type.Union([Type.Literal('client'), Type.Literal('database'), Type.Literal('loki')]),
  at: Type.String(), summary: Type.String(),
}, strict);
export type Evidence = Static<typeof Evidence>;

const Choice = Type.Object({
  id: Type.String(), label: Type.String(),
}, strict);
const Report = Type.Object({
  confidence: Type.Union([Type.Literal('confirmed'), Type.Literal('partial'), Type.Literal('needs-info')]),
  title: Type.String(), explanation: Type.String(), customerReply: Type.String(), nextStep: Type.String(),
}, strict);
export type DiagnosticReport = Static<typeof Report>;

export const DiagnosticResult = Type.Object({
  environment: Type.Union([Type.Literal('test'), Type.Literal('production')]),
  scenario: DiagnosticScenario,
  answer: Type.String(),
  report: Report,
  choices: Type.Array(Choice, { maxItems: 12 }),
  selectedChoice: Type.Optional(Type.String()),
  evidence: Type.Array(Evidence, { maxItems: 20 }),
  sources: Type.Object({
    archive: Type.Union([Type.Literal('read'), Type.Literal('unavailable')]),
    database: Type.Union([Type.Literal('read'), Type.Literal('unavailable'), Type.Literal('not-requested')]),
    loki: Type.Union([Type.Literal('matched'), Type.Literal('no-match'), Type.Literal('unavailable'), Type.Literal('unscoped')]),
  }, strict),
  engineering: Type.Optional(Type.Object({
    details: Type.Array(Type.String(), { maxItems: 24 }), codeLocations: Type.Array(Type.String(), { maxItems: 4 }),
  }, strict)),
}, strict);
export type DiagnosticResult = Static<typeof DiagnosticResult>;
