import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import { Strict, Text } from '../identity/schemas.js';
import { DomainError } from '../identity/store.js';
import { MaxSourceChars } from '../ai-templates/model.js';

export const questionId = Type.String({ pattern: '^[a-z][a-z0-9_]{0,63}$' });
export const question = Type.Object({
  id: questionId, text: Text(500), required: Type.Boolean(), maxLength: Type.Integer({ minimum: 1, maximum: 2000 }),
}, Strict);
const branch = Type.Array(question, { minItems: 1, maxItems: 50 });
const definitionSchema = Type.Object({
  entry: question, branches: Type.Object({ business: branch, no_business: branch }, Strict),
}, Strict);
export const answerSchema = Type.Object({
  answerId: Type.String(), questionId, question: Type.String(), answer: Type.String(),
}, Strict);
export type Definition = Static<typeof definitionSchema>;
export type Answer = Static<typeof answerSchema>;
export type Mode = keyof Definition['branches'];
export type Draft = { questionnaireVersion: string; businessMode: Mode | null; answers: Answer[] };
export type Snapshot = Draft & { businessMode: Mode };

export function definition(value: unknown): Definition {
  const invalid = new DomainError(503, 'POSITIONING_QUESTIONNAIRE_UNAVAILABLE');
  if (!Value.Check(definitionSchema, value) || !value.entry.required) throw invalid;
  for (const questions of Object.values(value.branches)) {
    if (new Set([value.entry, ...questions].map(q => q.id)).size !== questions.length + 1) throw invalid;
  }
  return value;
}

// Only classify explicit current activity. A future plan alone needs confirmation.
export function classify(text: string): Mode | null {
  const s = text.replace(/\s+/gu, '').replace(/[。！!，,.]+$/u, '');
  if (/[？?]|(?:算不算|是否|不确定|不知道|还没想好)/u.test(s)) return null;
  const negative = /^(?:我)?(?:目前|现在|暂时|当下)?(?:还|暂)?(?:没|没有|无|暂无)(?:的)?(?:业务|生意|项目)?$/u.test(s)
    || /(?:没(?:有)?|暂无|还未|尚未|无)(?:在做|开展|自己的|任何|具体的?|实际的?|固定的?|明确的?)?(?:业务|生意|项目)/u.test(s);
  const positive = /^(?:我)?(?:目前|现在|已经)?有(?:的|啊|了)?$/u.test(s)
    || /(?:^|[，。！,])(?:我(?:们)?|本人)?(?:现在|目前|一直|正在|主要|平时|已经|在)?(?:有(?:自己的)?(?:业务|生意|项目)|经营|从事|提供|开了|在做|做(?!过|好|不|什么)|主营|卖|承接|接单)/u.test(s);
  if (negative === positive) return null;
  return negative ? 'no_business' : 'business';
}

export function nextQuestion(def: Definition, draft: Draft) {
  if (!draft.businessMode) return draft.answers.length
    ? { ...def.entry, text: '你目前是否已有实际开展的业务？请回答“有”或“没有”。' } : def.entry;
  return def.branches[draft.businessMode].find(q => !draft.answers.some(a => a.questionId === q.id)) ?? null;
}

export function saveAnswer(def: Definition, draft: Draft, id: string, text: string): Draft {
  const next = nextQuestion(def, draft);
  const entry = id === def.entry.id;
  const followUp = entry && !draft.businessMode && draft.answers.length > 0;
  const current = next?.id === id ? next : entry ? def.entry :
    draft.businessMode && def.branches[draft.businessMode].find(q => q.id === id);
  const index = draft.answers.findIndex(a => a.questionId === id);
  if (!current || (next?.id !== id && index < 0)) throw new DomainError(400, 'POSITIONING_QUESTION_INVALID');
  const answer = text.trim();
  if ((!answer && current.required) || /\p{Surrogate}/u.test(answer) || answer.includes('\0') ||
      [...answer].length > current.maxLength) throw new DomainError(400, 'POSITIONING_ANSWER_INVALID');

  const item = { questionId: id, question: current.text, answer, answerId: '' };
  let answers = [...draft.answers];
  let businessMode = draft.businessMode;
  if (entry) {
    businessMode = classify(answer);
    const intro = followUp ? [...answers.filter(a => a.questionId === id), item] : [item];
    const previous = answers.filter(a => a.questionId !== id);
    // A clarification can confirm the original branch. Keep saved work until the switch is certain.
    const branch = businessMode && def.branches[businessMode];
    const keep = !branch || previous.every((a, i) => branch[i]?.id === a.questionId);
    answers = keep ? [...intro, ...previous] : intro;
  } else if (index >= 0) answers[index] = item;
  else answers.push(item);
  const result = { questionnaireVersion: draft.questionnaireVersion, businessMode, answers: answers.map((a, i) => ({ ...a, answerId: 'a' + (i + 1) })) };
  // Leave space to confirm the branch and finish the remaining questions after repeated clarifications.
  const remaining = businessMode ? def.branches[businessMode] : [def.entry, ...def.branches.business, ...def.branches.no_business];
  const reserve = remaining.filter(q => !businessMode || !answers.some(a => a.questionId === q.id))
    .reduce((total, q) => total + JSON.stringify(q.text).length + q.id.length + 128, 0);
  if (JSON.stringify(result).length + reserve > MaxSourceChars) throw new DomainError(400, 'POSITIONING_ANSWERS_TOO_LONG');
  return result;
}

export function snapshot(def: Definition, draft: Draft): Snapshot {
  const { businessMode, answers } = draft;
  const incomplete = new DomainError(409, 'POSITIONING_QUESTIONNAIRE_INCOMPLETE');
  if (!businessMode || answers[0]?.questionId !== def.entry.id) throw incomplete;
  const questions = def.branches[businessMode];
  const start = answers.length - questions.length;
  if (start < 1 || !answers.every((a, i) => {
    const q = i < start ? def.entry : questions[i - start];
    return q && a.questionId === q.id && a.answerId === 'a' + (i + 1)
      && (!q.required || a.answer.trim()) && [...a.answer].length <= q.maxLength;
  })) throw incomplete;
  return { questionnaireVersion: draft.questionnaireVersion, businessMode, answers: answers.filter(a => a.answer) };
}
