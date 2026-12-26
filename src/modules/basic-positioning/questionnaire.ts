import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { Strict, Text } from '../identity/schemas.js';
import { DomainError } from '../identity/store.js';
import { MaxSourceChars } from '../ai-templates/model.js';

const questionId = Type.String({ pattern: '^[a-z][a-z0-9_]{0,63}$' });
const maxLength = 2000;
const question = Type.Object({
  id: questionId, title: Text(500), description: Text(500), placeholder: Text(500),
  required: Type.Boolean(), maxLength: Type.Integer({ minimum: 1, maximum: maxLength }),
}, Strict);
const branch = Type.Array(question, { minItems: 1, maxItems: 50 });
const branches = Type.Object({ business: branch, no_business: branch }, Strict);
const definitionSchema = Type.Object({ branches }, Strict);
const questionnaireVersion = Text(64);
export const questionnaireSchema = Type.Object({ questionnaireVersion, branches }, Strict);
export const submissionSchema = Type.Object({
  questionnaireVersion,
  businessMode: Type.Union([Type.Literal('business'), Type.Literal('no_business')]),
  answers: Type.Array(Type.Object({ questionId, answer: Type.String({ maxLength }) }, Strict),
    { minItems: 1, maxItems: 50 }),
}, Strict);

export type Submission = Static<typeof submissionSchema>;
export type Snapshot = Omit<Submission, 'answers'> & {
  answers: Array<Submission['answers'][number] & { answerId: string; question: string }>;
};

export function definition(value: unknown) {
  const invalid = new DomainError(503, 'POSITIONING_QUESTIONNAIRE_UNAVAILABLE');
  if (!Value.Check(definitionSchema, value)) throw invalid;
  for (const questions of Object.values(value.branches)) {
    if (new Set(questions.map(q => q.id)).size !== questions.length) throw invalid;
  }
  return value;
}

// The client chooses a branch. Only published titles and submitted text enter the Agent snapshot.
export function snapshot(bank: Static<typeof definitionSchema>, input: Submission): Snapshot {
  const { questionnaireVersion, businessMode } = input;
  const questions = bank.branches[businessMode];
  const byId = new Map<string, string>();
  for (const { questionId, answer } of input.answers) {
    if (byId.has(questionId) || !questions.some(q => q.id === questionId))
      throw new DomainError(400, 'POSITIONING_QUESTION_INVALID');
    byId.set(questionId, answer.trim());
  }
  const answers: Snapshot['answers'] = [];
  for (const q of questions) {
    const answer = byId.get(q.id);
    if (!answer) {
      if (q.required) throw new DomainError(400, 'POSITIONING_QUESTIONNAIRE_INCOMPLETE');
      continue;
    }
    if (answer.includes('\0') || /\p{Surrogate}/u.test(answer) || [...answer].length > q.maxLength)
      throw new DomainError(400, 'POSITIONING_ANSWER_INVALID');
    answers.push({ answerId: 'a' + (answers.length + 1), questionId: q.id, question: q.title, answer });
  }
  if (!answers.length) throw new DomainError(400, 'POSITIONING_QUESTIONNAIRE_INCOMPLETE');
  const result = { questionnaireVersion, businessMode, answers };
  if (JSON.stringify(result).length > MaxSourceChars) throw new DomainError(400, 'POSITIONING_ANSWERS_TOO_LONG');
  return result;
}
