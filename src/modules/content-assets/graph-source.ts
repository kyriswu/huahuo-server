import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import type { Scope } from '../identity/store.js';
import { isParseOnlyDocument } from './file-extraction.js';
export const graphEnabled = (config: AppConfig | undefined, userId: string) => config?.assetGraphAccounts?.some(account => account === '*' || account === userId) ?? false;
export type GraphSource = {
  part: 'outline' | 'raw';
  revision: string;
  run?: string;
  resource?: string;
  objectVersion?: string;
  session: string;
  method: 'bearer' | 'cookie';
};
export const originalSql = `SELECT r.resource_id,r.object_version,r.file_name FROM content_asset_resource_refs ref
 JOIN resources r ON r.resource_id=ref.resource_id AND r.user_id=a.user_id AND r.status='ready'
 WHERE ref.content_asset_id=a.content_asset_id AND ref.usage='original'
 ORDER BY (ref.anchor IS NULL OR ref.anchor='raw') DESC,ref.ref_order LIMIT 1`;
export async function acceptsGraphOutline(tx: pg.PoolClient, userId: string, id: string, kind: string) {
  if (kind !== 'file')
    return ['creative', 'audio', 'link'].includes(kind);
  const { rows: [original] } = await tx.query(`SELECT f.file_name FROM content_assets a
  CROSS JOIN LATERAL (${originalSql}) f WHERE a.user_id=$1 AND a.content_asset_id=$2`, [userId, id]);
  return Boolean(original && !isParseOnlyDocument(original.file_name));
}
export async function markGraphSource(tx: pg.PoolClient, scope: Scope, eventId: string, source: Omit<GraphSource, 'session' | 'method'>) {
  if (!scope.sessionId)
    return;
  await tx.query(`UPDATE content_events SET graph_source=$3::jsonb,graph_due_at=now()
  WHERE user_id=$1 AND event_id=$2 AND graph_source IS NULL`, [scope.userId, eventId, JSON.stringify({ ...source, session: scope.sessionId, method: scope.authMethod ?? 'bearer' })]);
}
