import { Type, type Static } from '@sinclair/typebox';
import { Id, Strict } from '../identity/schemas.js';

export const chatKind = 'chat.reply';
export const maxChatSummaryChars = 500;
export const agentReplyKind = 'chat.agent-reply';
export const maxMaterialChars = 50_000;
export const chatInput = Type.Union([
  Type.Object({ type: Type.Literal('text'), text: Type.String({ minLength: 1, maxLength: maxMaterialChars, pattern: '^(?![\\s\\S]*\\u0000)[\\s\\S]*\\S' }) }, Strict),
  Type.Object({ type: Type.Literal('image'), resourceId: Id }, Strict),
]);
export type ChatInput = Static<typeof chatInput>;
