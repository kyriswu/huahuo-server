import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { AsrLogPage, AsrLogQuery, AsrStartupPage, AsrStartupQuery, AsrSummary, AsrSummaryQuery,
  type AsrLog, type AsrStartup } from '../../contracts/asr-transcription-logs.js';
import { ErrorSchema, success } from '../../contracts/envelope.js';
import { Envelope } from '../identity/schemas.js';
import { DomainError } from '../identity/store.js';
import type { AdminRouteGuard } from './routes.js';

const day = 86_400_000;

function millisecondsBetween(start: string, end: string) {
  return `CASE WHEN ${end} >= ${start}
    THEN round(extract(epoch FROM ${end}-${start})*1000)::double precision END`;
}

async function list(pool: pg.Pool, query: AsrLogQuery): Promise<AsrLogPage> {
  if (Boolean(query.before) !== Boolean(query.beforeTaskId) ||
      (query.from && query.to && Date.parse(query.from) >= Date.parse(query.to))) {
    throw new DomainError(400,'ASR_LOG_FILTER_INVALID');
  }
  const values: (number | string)[] = [];
  const bind = (value: number | string) => '$' + values.push(value);
  const filters: string[] = [];
  if (query.userId) filters.push(`user_id=${bind(query.userId)}`);
  if (query.taskId) filters.push(`task_id=${bind(query.taskId)}`);
  if (query.resourceId) {
    const id = bind(query.resourceId);
    filters.push(`(resource_id=${id} OR source_resource_id=${id})`);
  }
  if (query.state) filters.push(`state=${bind(query.state)}`);
  if (query.from) filters.push(`finished_at>=${bind(query.from)}::timestamptz`);
  else if (!query.userId && !query.taskId && !query.resourceId && !query.to)
    filters.push("finished_at>=now()-interval '7 days'");
  if (query.to) filters.push(`finished_at<${bind(query.to)}::timestamptz`);
  if (query.before && query.beforeTaskId) {
    filters.push(`(finished_at,task_id)<(${bind(query.before)}::timestamptz,${bind(query.beforeTaskId)}::uuid)`);
  }
  const limit = query.limit ?? 30;
  const {rows} = await pool.query<AsrLog>(`
    SELECT l.task_id AS "taskId",l.user_id AS "userId",l.resource_id AS "resourceId",l.source_resource_id AS "sourceResourceId",
      l.asset_id AS "assetId",l.source_kind AS "sourceKind",
      l.state,l.error_code AS "errorCode",l.tianlai_error_code AS "tianlaiErrorCode",
      l.trace_id AS "traceId",l.created_at AS "createdAt",l.accepted_at AS "acceptedAt",
      to_char(l.finished_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "finishedAt",
      l.audio_duration_ms::double precision AS "audioDurationMs",l.processing_ms::double precision AS "processingMs",
      l.elapsed_ms::double precision AS "elapsedMs",${millisecondsBetween('l.created_at','l.accepted_at')} AS "waitToAcceptedMs",
      l.allocation_id AS "allocationId",l.compute_provider AS "computeProvider",l.compute_device AS "computeDevice",
      l.compute_qos AS "computeQos",l.upload_attempts AS "uploadAttempts",l.recovered,l.delivery
    FROM asr_transcription_logs l ${filters.length ? 'WHERE '+filters.join(' AND ') : ''}
    ORDER BY l.finished_at DESC,l.task_id DESC LIMIT ${bind(limit+1)}`, values);
  const items = rows.slice(0,limit);
  const last = items.at(-1);
  return {items,nextCursor:rows.length>limit && last ? {finishedAt:last.finishedAt,taskId:last.taskId} : null};
}

async function summary(pool: pg.Pool, query: AsrSummaryQuery): Promise<AsrSummary> {
  const end = query.to ? new Date(query.to) : new Date();
  const start = query.from ? new Date(query.from) : new Date(end.getTime()-7*day);
  const range = end.getTime()-start.getTime();
  if (!(range>0 && range<=31*day)) throw new DomainError(400,'ASR_LOG_SUMMARY_RANGE_INVALID');
  const {rows:[totals]} = await pool.query<Omit<AsrSummary,'from'|'to'>>(`
    SELECT count(*)::int AS "completedTasks",
      count(*) FILTER (WHERE state='succeeded')::int AS "successfulTasks",
      count(processing_ms)::int AS "knownProcessingTasks",
      coalesce(sum(audio_duration_ms) FILTER (WHERE state='succeeded'),0)::double precision AS "audioDurationMs",
      coalesce(sum(processing_ms),0)::double precision AS "processingMs"
    FROM asr_transcription_logs WHERE finished_at >= $1 AND finished_at < $2
    ${query.userId ? 'AND user_id=$3' : ''}`,query.userId ? [start,end,query.userId] : [start,end]);
  return {from:start.toISOString(),to:end.toISOString(),...totals!};
}

async function listPodStartups(pool: pg.Pool, query: AsrStartupQuery): Promise<AsrStartupPage> {
  if (Boolean(query.before) !== Boolean(query.beforeAllocationId)) throw new DomainError(400,'ASR_LOG_FILTER_INVALID');
  const values: unknown[] = [];
  const filters = ['pod_ready_at IS NOT NULL'];
  if (query.scope) filters.push("provider='acs'");
  if (query.scope === 'current') {
    filters.push("state IN ('active','releasing') AND pod_ended_at IS NULL");
  } else {
    values.push(query.days ?? 7);
    const historyTime = query.scope === 'history' ? 'coalesce(pod_ended_at,pod_ready_at)' : 'pod_ready_at';
    filters.push(`${historyTime} >= now()-$1::int*interval '1 day'`);
    if (query.scope === 'history') filters.push("(state='released' OR pod_ended_at IS NOT NULL)");
  }
  if (query.before) {
    values.push(query.before,query.beforeAllocationId);
    filters.push(`(pod_ready_at,id)<($${values.length-1}::timestamptz,$${values.length}::uuid)`);
  }
  const {rows} = await pool.query<AsrStartup>(`
    SELECT a.id AS "allocationId",a.pod_name AS "podName",a.compute_device AS device,a.gpu_best_effort AS "bestEffort",
      a.state,a.pod_end_reason AS "endReason",a.pod_started_at AS "startedAt",a.pod_ended_at AS "endedAt",
      to_char(a.pod_ready_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "readyAt",
      ${millisecondsBetween('a.pod_started_at','a.pod_ready_at')} AS "startupMs",
      ${millisecondsBetween('a.container_started_at','a.pod_ready_at')} AS "containerStartupMs",
      ${millisecondsBetween('a.pod_started_at',"coalesce(a.pod_ended_at,case when a.state='active' then now() end)")} AS "lifetimeMs",
      (SELECT count(*)::int FROM asr_transcription_logs l WHERE l.allocation_id=a.id AND l.delivery IS NOT NULL) AS "deliveredTasks"
    FROM (SELECT id,state,pod_name,compute_device,gpu_best_effort,pod_started_at,container_started_at,
        pod_ready_at,pod_ended_at,pod_end_reason FROM funasr_allocations WHERE ${filters.join(' AND ')}
      ORDER BY pod_ready_at DESC,id DESC LIMIT 31) a ORDER BY a.pod_ready_at DESC,a.id DESC`,values);
  const items = rows.slice(0,30);
  const last = items.at(-1);
  return {items,nextCursor:rows.length>30 && last ? {readyAt:last.readyAt,allocationId:last.allocationId} : null};
}

export function registerAsrLogAdminRoutes(app: FastifyInstance, pool: pg.Pool, auth: AdminRouteGuard['auth']) {
  const errors = {400:ErrorSchema,401:ErrorSchema,403:ErrorSchema};
  app.get<{Querystring:AsrLogQuery}>('/admin/api/v1/asr/transcription-logs', {
    preHandler:auth, schema:{querystring:AsrLogQuery,response:{200:Envelope(AsrLogPage),...errors}},
  },async(req,reply) => {
    reply.header('Cache-Control','no-store');
    return success(await list(pool,req.query),req.id);
  });
  app.get<{Querystring:AsrSummaryQuery}>('/admin/api/v1/asr/transcription-log-summary', {
    preHandler:auth, schema:{querystring:AsrSummaryQuery,response:{200:Envelope(AsrSummary),...errors}},
  },async(req,reply) => {
    reply.header('Cache-Control','no-store');
    return success(await summary(pool,req.query),req.id);
  });
  app.get<{Querystring:AsrStartupQuery}>('/admin/api/v1/asr/pod-startups', {
    preHandler:auth, schema:{querystring:AsrStartupQuery,response:{200:Envelope(AsrStartupPage),...errors}},
  },async(req,reply) => {
    reply.header('Cache-Control','no-store');
    return success(await listPodStartups(pool,req.query),req.id);
  });
}
