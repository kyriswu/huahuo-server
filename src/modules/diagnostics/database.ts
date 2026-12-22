import pg from 'pg';
import { readMetadata, type MetadataQuery, type MetadataScope } from './metadata.js';
import { DomainError } from '../../lib/domain-error.js';
import type { AppConfig } from '../../config/config.js';
import type { DiagnosticScenario } from '../../contracts/diagnostics.js';
import { readerRole, type DiagnosticSettings } from './config.js';
import type { ResourceState } from './remote.js';
import { tracePattern, type LogIdentity } from './archive.js';

export interface RegisteredLog {
  logId: string; userId: string; logDate: string; resourceId: string;
  bucket: string; version: string; size: number;
}
export interface LogReferenceHint { idPrefix:string; date:string }
export interface Candidate {
  id: string; taskId: string | null; assetId: string | null; resourceId: string | null;
  at: Date; updatedAt: Date; state: string | null; errorCode: string | null;
  traceId: string | null; resource: ResourceState;
  bytes: number | null; acceptedAt: Date | null; finishedAt: Date | null;
  logState: string | null; linked: boolean;
}
interface CandidateRow {
  id: string; taskId: string | null; assetId: string | null; resourceId: string | null;
  at: Date; updatedAt: Date; state: string | null; errorCode: string | null;
  traceId: string | null; resourceReady: boolean; linked: boolean;
  bytes: string | number | null; acceptedAt: Date | null; finishedAt: Date | null; logState: string | null;
}
export interface TaskFact { taskId: string; traceId: string; kind: string; state: string; errorCode: string | null; at: Date; updatedAt: Date }
type Metadata = { at:Date; kind:string; state:string; errorCode:string|null };
export interface BusinessReader {
  queryMetadata?(input:MetadataQuery,scope:MetadataScope|undefined,signal:AbortSignal):Promise<string>;
  metadata?(user:string,from:number,to:number,dataset:'tasks'|'assets',signal:AbortSignal):Promise<Metadata[]>;
  registeredCopies(hint: LogIdentity, size: number, signal: AbortSignal): Promise<RegisteredLog[]>;
  registeredByHint?(hint: LogReferenceHint, signal: AbortSignal): Promise<RegisteredLog[]>;
  tasksByTrace(userId: string, from: number, to: number, traces: string[], signal: AbortSignal): Promise<TaskFact[]>;
  registeredLog(logId: string, signal: AbortSignal): Promise<RegisteredLog | undefined>;
  candidates(userId: string, from: number, to: number, scenario: Exclude<DiagnosticScenario, 'unknown'>, signal: AbortSignal):
    Promise<{ items: Candidate[]; truncated: boolean }>;
}
const pageSize = 12;

export function diagnosticPool(settings: DiagnosticSettings, config: AppConfig) {
  const pool = new pg.Pool({
    connectionString: settings.databaseUrl, ssl: config.ssl, max: 2, connectionTimeoutMillis: 2000,
    statement_timeout: 3000, query_timeout: 4000, idle_in_transaction_session_timeout: 5000,
    application_name: 'huahuo-diagnostics-reader', options: '-c default_transaction_read_only=on',
  });
  pool.on('error', () => {});
  return pool;
}

/** Re-check the effective identity, privileges and transaction mode before
 * every group of business reads. This also catches a provisioner accidentally
 * granting the login a mutation privilege after deployment. */
export async function assertReadOnlyConnection(client: Pick<pg.PoolClient, 'query'>, expectedDatabase: string) {
  const { rows: [role] } = await client.query<{ safe: boolean }>(`
    SELECT session_user=$1 AND current_user=$1 AND current_database()=$2
      AND current_setting('transaction_read_only')='on'
      AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR r.rolbypassrls)
      AND NOT EXISTS(SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member=r.oid)
      AND NOT has_schema_privilege('public','CREATE')
      AND NOT has_database_privilege(current_database(),'CREATE')
      AND NOT EXISTS(SELECT 1 FROM pg_catalog.pg_class c
        JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public'
        AND c.relkind IN ('r','p','v','m','f')
        AND (has_table_privilege(c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
          OR has_any_column_privilege(c.oid,'INSERT,UPDATE,REFERENCES')))
      AS safe
    FROM pg_catalog.pg_roles r WHERE r.rolname=current_user`, [readerRole, expectedDatabase]);
  if (!role?.safe) throw new DomainError(503, 'DIAGNOSTICS_DATABASE_NOT_READ_ONLY');
}

const uploadSql = `
  SELECT r.resource_id AS id, NULL::uuid AS "taskId", link.asset_id AS "assetId",
    r.resource_id AS "resourceId",r.created_at AS at,r.created_at AS "updatedAt",
    r.status AS state,NULL::text AS "errorCode",NULL::text AS "traceId",
    r.status='ready' AS "resourceReady", (link.asset_id IS NOT NULL) AS linked,
    r.size_bytes AS bytes,NULL::timestamptz AS "acceptedAt",NULL::timestamptz AS "finishedAt",NULL::text AS "logState"
  FROM public.resources r
  LEFT JOIN LATERAL (
    SELECT a.content_asset_id AS asset_id
    FROM public.content_asset_resource_refs ref
    JOIN public.content_assets a ON a.content_asset_id=ref.content_asset_id AND a.user_id=r.user_id AND a.state='active'
    WHERE ref.resource_id=r.resource_id AND ref.usage='original'
    ORDER BY a.created_at DESC,a.content_asset_id DESC LIMIT 1
  ) link ON true
  WHERE r.user_id=$1 AND r.created_at>=$2 AND r.created_at<$3
  ORDER BY r.created_at DESC,r.resource_id DESC LIMIT $4`;

const asrSql = `
  SELECT t.id,t.id AS "taskId",a.content_asset_id AS "assetId",r.resource_id AS "resourceId",
    t.created_at AS at,t.updated_at AS "updatedAt",t.state,t.error_code AS "errorCode",t.trace_id AS "traceId",
    COALESCE(r.status='ready',false) AS "resourceReady",
    EXISTS(SELECT 1 FROM public.content_asset_resource_refs ref
      WHERE ref.content_asset_id=a.content_asset_id AND ref.resource_id=r.resource_id AND ref.usage='original') AS linked,
    r.size_bytes AS bytes,COALESCE(l.accepted_at,j.gpu_accepted_at) AS "acceptedAt",l.finished_at AS "finishedAt",l.state AS "logState"
  FROM public.tasks t
  JOIN public.funasr_jobs j ON j.task_id=t.id AND j.asset_id IS NOT NULL
  LEFT JOIN public.content_assets a ON a.content_asset_id=j.asset_id AND a.user_id=t.user_id AND a.state='active'
  LEFT JOIN public.resources r ON r.resource_id=j.resource_id AND r.user_id=t.user_id
  LEFT JOIN public.asr_transcription_logs l ON l.task_id=t.id AND l.user_id=t.user_id
  WHERE t.user_id=$1 AND t.kind='content-asset.transcribe'
    AND t.created_at>=$2 AND t.created_at<$3
  ORDER BY t.created_at DESC,t.id DESC LIMIT $4`;

// Shared parsed documents carry an explicit source/version and task.
const documentSql = `
  SELECT d.id,t.id AS "taskId",link.asset_id AS "assetId",r.resource_id AS "resourceId",
    COALESCE(t.created_at,d.created_at) AS at,COALESCE(t.updated_at,d.updated_at) AS "updatedAt",
    COALESCE(t.state,CASE WHEN d.char_count IS NOT NULL THEN 'succeeded' END) AS state,
    t.error_code AS "errorCode",t.trace_id AS "traceId",
    COALESCE(r.status='ready',false) AS "resourceReady",(link.asset_id IS NOT NULL) AS linked,
    r.size_bytes AS bytes,NULL::timestamptz AS "acceptedAt",NULL::timestamptz AS "finishedAt",NULL::text AS "logState"
  FROM public.file_documents d
  LEFT JOIN public.tasks t ON t.id=d.task_id AND t.user_id=d.user_id AND t.kind='file-document.parse'
  LEFT JOIN public.resources r ON r.resource_id=d.resource_id AND r.user_id=d.user_id AND r.object_version=d.object_version
  LEFT JOIN LATERAL (
    SELECT a.content_asset_id AS asset_id
    FROM public.content_asset_parts p
    JOIN public.content_assets a ON a.content_asset_id=p.content_asset_id AND a.user_id=d.user_id AND a.state='active' AND a.asset_kind='file'
    WHERE p.part='raw' AND (p.file_document_id=d.id OR p.pending_file_document_id=d.id)
      AND EXISTS(SELECT 1 FROM public.content_asset_resource_refs ref
        WHERE ref.content_asset_id=a.content_asset_id AND ref.resource_id=r.resource_id AND ref.usage='original')
    ORDER BY a.created_at DESC,a.content_asset_id DESC LIMIT 1
  ) link ON true
  WHERE d.user_id=$1 AND d.resource_id IS NOT NULL
    AND COALESCE(t.created_at,d.created_at)>=$2 AND COALESCE(t.created_at,d.created_at)<$3
    AND (d.task_id IS NULL OR t.id IS NOT NULL)
  ORDER BY at DESC,d.id DESC LIMIT $4`;

const queries = { upload: uploadSql, transcription: asrSql, document: documentSql };

export class PostgresBusinessReader implements BusinessReader {
  private readonly expectedDatabase: string;
  constructor(private readonly pool: pg.Pool, databaseUrl: string) {
    this.expectedDatabase = decodeURIComponent(new URL(databaseUrl).pathname.slice(1));
  }
  private async read<T>(signal: AbortSignal, operation: (client: pg.PoolClient) => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    const client = await this.pool.connect();
    let discard = false;
    try {
      await client.query('BEGIN READ ONLY');
      await assertReadOnlyConnection(client, this.expectedDatabase);
      signal.throwIfAborted();
      const result = await operation(client);
      signal.throwIfAborted();
      await client.query('COMMIT');
      return result;
    } catch (error) {
      discard = true;
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { client.release(discard); }
  }

  queryMetadata(input:MetadataQuery,scope:MetadataScope|undefined,signal:AbortSignal) {
    return this.read(signal,client=>readMetadata(client,input,scope));
  }
  metadata(user:string,from:number,to:number,dataset:'tasks'|'assets',signal:AbortSignal) {
    if (!Number.isFinite(from) || !Number.isFinite(to) || to<=from || to-from>86_400_000) throw new DomainError(400,'DIAGNOSTICS_RANGE_INVALID');
    const sql=dataset==='assets'
      ? 'SELECT created_at AS at,asset_kind AS kind,state,NULL::text AS "errorCode" FROM public.content_assets WHERE user_id=$1 AND created_at>=$2 AND created_at<$3 ORDER BY created_at DESC LIMIT 25'
      : 'SELECT created_at AS at,kind,state,error_code AS "errorCode" FROM public.tasks WHERE user_id=$1 AND created_at>=$2 AND created_at<$3 ORDER BY created_at DESC LIMIT 25';
    return this.read(signal,async client=>(await client.query<Metadata>(sql,[user,new Date(from),new Date(to)])).rows);
  }

  registeredLog(logId: string, signal: AbortSignal) {
    return this.read(signal, async client => {
      const { rows: [record] } = await client.query<Omit<RegisteredLog, 'size'> & { size: string }>(`
        SELECT log_id AS "logId", user_id AS "userId",log_date::text AS "logDate",resource_id AS "resourceId",
          storage_bucket AS bucket,object_version AS version,size_bytes AS size
        FROM public.client_logs WHERE log_id=$1 AND expires_at>now()`, [logId]);
      return record ? { ...record, size: Number(record.size) } : undefined;
    });
  }

  registeredCopies(hint: LogIdentity, size: number, signal: AbortSignal) {
    return this.read(signal, async client => {
      const { rows } = await client.query<Omit<RegisteredLog, 'size'> & { size: string }>(`
        SELECT log_id AS "logId", user_id AS "userId", log_date::text AS "logDate", resource_id AS "resourceId",
          storage_bucket AS bucket, object_version AS version, size_bytes AS size
        FROM public.client_logs WHERE user_id=$1 AND log_date=$2 AND size_bytes=$3 AND expires_at>now()
        ORDER BY log_id DESC LIMIT 2`, [hint.userId, hint.logDate, size]);
      return rows.map(row => ({ ...row, size: Number(row.size) }));
    });
  }

  registeredByHint(hint: LogReferenceHint, signal: AbortSignal) {
    const date = Date.parse(hint.date + 'T00:00:00Z');
    if (!/^[a-f0-9]{8}[a-f0-9-]{0,28}$/i.test(hint.idPrefix) || !/^\d{4}-\d{2}-\d{2}$/.test(hint.date) ||
        !Number.isFinite(date) || new Date(date).toISOString().slice(0,10) !== hint.date)
      return Promise.resolve([]);
    return this.read(signal, async client => {
      const { rows } = await client.query<Omit<RegisteredLog, 'size'> & { size: string }>(`
        SELECT log_id AS "logId", user_id AS "userId", log_date::text AS "logDate", resource_id AS "resourceId",
          storage_bucket AS bucket, object_version AS version, size_bytes AS size
        FROM public.client_logs
        WHERE log_date=$1 AND expires_at>now() AND (log_id::text LIKE $2 OR user_id::text LIKE $2)
        ORDER BY log_id DESC LIMIT 2`, [hint.date, hint.idPrefix.toLowerCase()+'%']);
      return rows.map(row=>({...row,size:Number(row.size)}));
    });
  }

  tasksByTrace(userId: string, from: number, to: number, traces: string[], signal: AbortSignal) {
    if (!traces.length || traces.length > 6 || traces.some(t => !tracePattern.test(t)) ||
        !Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > 48 * 60 * 60_000)
      throw new DomainError(400, 'DIAGNOSTICS_RANGE_INVALID');
    return this.read(signal, async client => {
      const { rows } = await client.query<TaskFact>(`
        SELECT id AS "taskId", trace_id AS "traceId", kind, state, error_code AS "errorCode",
          created_at AS at, updated_at AS "updatedAt" FROM public.tasks
        WHERE user_id=$1 AND created_at>=$2 AND created_at<$3 AND trace_id=ANY($4::text[])
        ORDER BY created_at DESC,id DESC LIMIT 6`, [userId, new Date(from), new Date(to), traces]);
      return rows;
    });
  }

  candidates(userId: string, from: number, to: number, scenario: Exclude<DiagnosticScenario, 'unknown'>, signal: AbortSignal) {
    if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from || to - from > 48 * 60 * 60_000)
      throw new DomainError(400, 'DIAGNOSTICS_RANGE_INVALID');
    return this.read(signal, async client => {
      const { rows } = await client.query<CandidateRow>(queries[scenario], [userId, new Date(from), new Date(to), pageSize + 1]);
      const items = rows.slice(0, pageSize).map(row => ({
        ...row, traceId: row.traceId && tracePattern.test(row.traceId) ? row.traceId : null,
        resource: (row.resourceReady ? row.linked ? 'linked-ready' : 'ready' : 'unknown') as ResourceState,
        bytes: row.bytes === null ? null : Number(row.bytes),
      }));
      return { items, truncated: rows.length > pageSize };
    });
  }
}
