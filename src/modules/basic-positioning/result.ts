import { Type, type Static } from '@sinclair/typebox';
import { Strict } from '../identity/schemas.js';
import { MaxOutputChars } from '../ai-templates/model.js';

export const schemaVersion = 'v1';
const text = Type.String({ pattern: '^(?![\\s\\S]*\\u0000)(?=[\\s\\S]*\\S)' });
const sourceAnswerIds = Type.Array(Type.String(), { minItems: 1, uniqueItems: true });
const field = Type.Object({ value: text, sourceAnswerIds }, Strict);
const single = Type.Union([field, Type.Null()]);
const list = Type.Array(field);
const topic = Type.Object({ title: text, angle: text, sourceAnswerIds }, Strict);
export const resultSchema = Type.Object({
  markdown: Type.String({ minLength: 1, maxLength: MaxOutputChars }),
  facts: Type.Object({
    industry: single, productsOrServices: list, customerRegions: list, servedAudiences: list,
    intendedAudiences: list, intendedContentDirections: list, strengths: list, interests: list,
    readingHabits: list, workHistory: list, educationMajor: single,
  }, Strict),
  recommendations: Type.Object({
    targetAudiences: list, contentDirections: list, firstTopic: Type.Union([topic, Type.Null()]),
  }, Strict),
}, Strict);
export type PositioningResult = Static<typeof resultSchema>;
