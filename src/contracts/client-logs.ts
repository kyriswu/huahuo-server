import { Type, type Static } from '@sinclair/typebox';
import { Id, Strict } from '../modules/identity/schemas.js';

export const LogDate = Type.String({ format: 'date', pattern: '^(?!0000)[0-9]{4}-[0-9]{2}-[0-9]{2}$' });
export const RegisterClientLog = Type.Object({ resourceId: Id, logDate: LogDate }, Strict);
export type RegisterClientLog = Static<typeof RegisterClientLog>;
export const ClientLogQuery = Type.Object({
  userId: Type.Optional(Id), from: Type.Optional(LogDate), to: Type.Optional(LogDate),
  before: Type.Optional(Type.String({ format: 'date-time' })), beforeId: Type.Optional(Id),
}, Strict);
export type ClientLogQuery = Static<typeof ClientLogQuery>;
export const ClientLogItem = Type.Object({
  logId: Id, userId: Id, phoneMasked: Type.Union([Type.String(), Type.Null()]),
  logDate: LogDate, uploadedAt: Type.String(), sizeBytes: Type.Integer(),
});
export type ClientLogItem = Static<typeof ClientLogItem>;
export const ClientLogPage = Type.Object({ items: Type.Array(ClientLogItem), hasMore: Type.Boolean() });
export type ClientLogPage = Static<typeof ClientLogPage>;
