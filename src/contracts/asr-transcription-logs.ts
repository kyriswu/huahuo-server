import { Type, type Static, type TSchema } from '@sinclair/typebox';
import { Id, Strict } from '../modules/identity/schemas.js';

const State = Type.Union([Type.Literal('succeeded'),Type.Literal('failed'),Type.Literal('cancelled')]);
const Milliseconds = Type.Integer({minimum:0});
const DateTime = Type.String({format:'date-time'});
const Nullable = <T extends TSchema>(schema: T) => Type.Union([schema,Type.Null()]);
const Range = {from:Type.Optional(DateTime),to:Type.Optional(DateTime)};
const Cursor = Type.Object({finishedAt:DateTime,taskId:Id},Strict);

export const AsrLogQuery = Type.Object({
  ...Range, state:Type.Optional(State), userId:Type.Optional(Id), resourceId:Type.Optional(Id), taskId:Type.Optional(Id),
  before:Type.Optional(DateTime), beforeTaskId:Type.Optional(Id), limit:Type.Optional(Type.Integer({minimum:1,maximum:100})),
},Strict);
export type AsrLogQuery = Static<typeof AsrLogQuery>;

const AsrLog = Type.Object({
  taskId:Id,userId:Id,resourceId:Id,sourceResourceId:Nullable(Id),assetId:Nullable(Id),
  sourceKind:Type.Union([Type.Literal('asset'),Type.Literal('video'),Type.Literal('link')]),
  state:State,errorCode:Nullable(Type.String()),tianlaiErrorCode:Nullable(Type.String()),traceId:Type.String(),
  createdAt:DateTime,acceptedAt:Nullable(DateTime),finishedAt:DateTime,
  audioDurationMs:Nullable(Milliseconds),processingMs:Nullable(Milliseconds),elapsedMs:Milliseconds,
  waitToAcceptedMs:Nullable(Milliseconds),allocationId:Nullable(Id),computeProvider:Nullable(Type.String()),
  computeDevice:Nullable(Type.String()),computeQos:Nullable(Type.String()),uploadAttempts:Type.Integer({minimum:0}),
  recovered:Type.Boolean(),delivery:Nullable(Type.String()),
},Strict);
export type AsrLog = Static<typeof AsrLog>;
export const AsrLogPage = Type.Object({items:Type.Array(AsrLog),nextCursor:Nullable(Cursor)},Strict);
export type AsrLogPage = Static<typeof AsrLogPage>;

export const AsrSummaryQuery = Type.Object({...Range,userId:Type.Optional(Id)},Strict);
export type AsrSummaryQuery = Static<typeof AsrSummaryQuery>;
export const AsrSummary = Type.Object({
  from:DateTime,to:DateTime,completedTasks:Type.Integer(),successfulTasks:Type.Integer(),knownProcessingTasks:Type.Integer(),
  audioDurationMs:Milliseconds,processingMs:Milliseconds,
},Strict);
export type AsrSummary = Static<typeof AsrSummary>;

export const AsrStartupQuery = Type.Object({
  scope:Type.Optional(Type.Union([Type.Literal('current'),Type.Literal('history')])),
  days:Type.Optional(Type.Integer({minimum:1,maximum:30})),before:Type.Optional(DateTime),beforeAllocationId:Type.Optional(Id),
},Strict);
export type AsrStartupQuery = Static<typeof AsrStartupQuery>;
const AsrStartup = Type.Object({
  allocationId:Id,podName:Nullable(Type.String()),device:Nullable(Type.String()),bestEffort:Nullable(Type.Boolean()),
  state:Type.String(),endReason:Nullable(Type.String()),startedAt:Nullable(DateTime),readyAt:DateTime,endedAt:Nullable(DateTime),
  startupMs:Nullable(Milliseconds),containerStartupMs:Nullable(Milliseconds),lifetimeMs:Nullable(Milliseconds),
  deliveredTasks:Type.Integer({minimum:0}),
},Strict);
export type AsrStartup = Static<typeof AsrStartup>;
export const AsrStartupPage = Type.Object({
  items:Type.Array(AsrStartup),nextCursor:Nullable(Type.Object({readyAt:DateTime,allocationId:Id},Strict)),
},Strict);
export type AsrStartupPage = Static<typeof AsrStartupPage>;
