import { Type, type Static } from '@sinclair/typebox';
import { Strict } from '../identity/schemas.js';

export const maxChatSummaryChars = 500;
export const chatSearchRole = Type.Union([Type.Literal('user'), Type.Literal('assistant')]);
export const chatSearchMessage = Type.Object({
  messageId: Type.String({minLength:1, maxLength:256, pattern:'^[^\\u0000]+$'}),
  role: chatSearchRole,
  text: Type.String({minLength:1, pattern:'^(?![\\s\\S]*\\u0000)[\\s\\S]*\\S'}),
  createdAt: Type.String({format:'date-time'}),
}, Strict);
export type ChatSearchMessage = Static<typeof chatSearchMessage>;
export const agentReplyKind = 'chat.agent-reply';
export const maxMaterialChars = 50_000;
