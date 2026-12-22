import { Type, type Static } from '@sinclair/typebox';
import { Id, Strict } from '../identity/schemas.js';

export const chatKind = 'chat.reply';
export const maxChatSummaryChars = 500;
export const chatAttachmentKind = 'chat.prepare-attachment';
export const maxMaterialChars = 50_000;
export const maxChatPdfBytes = 20 * 1024 * 1024;
const question = Type.String({ minLength: 1, maxLength: maxMaterialChars, pattern: '^(?![\\s\\S]*\\u0000)[\\s\\S]*\\S' });
export const chatInput = Type.Union([
  Type.Object({ type: Type.Literal('text'), text: question }, Strict),
  Type.Object({ type: Type.Literal('image'), resourceId: Id, text: Type.Optional(question) }, Strict),
  Type.Object({ type: Type.Literal('file'), resourceId: Id, text: Type.Optional(question) }, Strict),
]);
export type ChatInput = Static<typeof chatInput>;
