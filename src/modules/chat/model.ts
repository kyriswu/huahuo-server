import { Type, type Static } from '@sinclair/typebox';
import { Id, Strict } from '../identity/schemas.js';

export const chatKind = 'chat.reply';
export const chatAttachmentKind = 'chat.prepare-attachment';
export const agentReplyKind = 'chat.agent-reply';
export const maxMaterialChars = 50_000;
export const maxChatPdfBytes = 20 * 1024 * 1024;
export const chatInput = Type.Union([
  Type.Object({ type: Type.Literal('text'), text: Type.String({ minLength: 1, maxLength: maxMaterialChars, pattern: '^(?![\\s\\S]*\\u0000)[\\s\\S]*\\S' }) }, Strict),
  Type.Object({ type: Type.Literal('image'), resourceId: Id }, Strict),
  Type.Object({ type: Type.Literal('file'), resourceId: Id }, Strict),
]);
export type ChatInput = Static<typeof chatInput>;
