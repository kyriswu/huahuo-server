import { Type, type Static } from '@sinclair/typebox';
import { Id, Strict } from '../modules/identity/schemas.js';

export const DocumentParseLogQuery = Type.Object({ userId: Id }, Strict);
export const DocumentParseLog = Type.Object({
  taskId: Id,
  fileName: Type.Union([Type.String(), Type.Null()]),
  createdAt: Type.String({ format: 'date-time' }),
  state: Type.Union([
    Type.Literal('queued'), Type.Literal('processing'), Type.Literal('cancelling'),
    Type.Literal('succeeded'), Type.Literal('failed'), Type.Literal('cancelled'),
  ]),
  errorCode: Type.Union([Type.String(), Type.Null()]),
}, Strict);
export const DocumentParseLogList = Type.Object({ items: Type.Array(DocumentParseLog, { maxItems: 50 }) }, Strict);

export type DocumentParseLogQuery = Static<typeof DocumentParseLogQuery>;
export type DocumentParseLog = Static<typeof DocumentParseLog>;
export type DocumentParseLogList = Static<typeof DocumentParseLogList>;
