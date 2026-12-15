import { Type, type Static } from '@sinclair/typebox';
import { Id, Strict } from '../modules/identity/schemas.js';

const DocumentParseLogState = Type.Union([
  Type.Literal('queued'), Type.Literal('processing'), Type.Literal('cancelling'),
  Type.Literal('succeeded'), Type.Literal('failed'), Type.Literal('cancelled'),
]);
const DocumentParseLogPeriod = Type.Union([Type.Literal('day'), Type.Literal('week'), Type.Literal('month')]);
export const DocumentParseLogQuery = Type.Object({
  userId: Type.Optional(Id),
  state: Type.Optional(DocumentParseLogState),
  period: Type.Optional(DocumentParseLogPeriod),
}, Strict);
export const DocumentParseLog = Type.Object({
  taskId: Id,
  userId: Id,
  fileName: Type.Union([Type.String(), Type.Null()]),
  createdAt: Type.String({ format: 'date-time' }),
  state: DocumentParseLogState,
  errorCode: Type.Union([Type.String(), Type.Null()]),
}, Strict);
export const DocumentParseLogList = Type.Object({ items: Type.Array(DocumentParseLog, { maxItems: 50 }) }, Strict);

export type DocumentParseLogQuery = Static<typeof DocumentParseLogQuery>;
export type DocumentParseLog = Static<typeof DocumentParseLog>;
export type DocumentParseLogList = Static<typeof DocumentParseLogList>;
