import { Type, type Static } from '@sinclair/typebox';
import { digest } from '../../lib/crypto.js';
import { Strict, Text } from '../identity/schemas.js';

// Mastra thread and message IDs are opaque, including non-UUID legacy IDs.
export const ChatSource = Type.Object({ threadId: Text(255), messageId: Text(255) }, Strict);
export type ChatSource = Static<typeof ChatSource>;
export const MessageAssetsQuery = Type.Object({
  threadId: Text(255), messageIds: Type.Array(Text(255), { minItems: 1, maxItems: 100 }),
}, Strict);
export type MessageAssetsQuery = Static<typeof MessageAssetsQuery>;

export const chatSourcePrefix = 'chat_msg:';
export function chatSourceId({ threadId, messageId }: ChatSource) {
  return chatSourcePrefix + digest(JSON.stringify([threadId, messageId]));
}
