import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import type { Scope } from '../identity/store.js';
import { CONTENT_ASSET_PART_MAX_CHARS, documentImportSql } from './file-formats.js';
export type GraphSource = {
  part: 'outline' | 'raw';
  revision: string;
  run?: string;
  resource?: string;
  objectVersion?: string;
  session: string;
  method: 'bearer' | 'cookie';
};
export const originalSql = `SELECT r.resource_id,r.object_version FROM content_asset_resource_refs ref
 JOIN resources r ON r.resource_id=ref.resource_id AND r.user_id=a.user_id AND r.status='ready'
 WHERE ref.content_asset_id=a.content_asset_id AND ref.usage='original'
   AND r.mime_type ILIKE 'image/%'
 ORDER BY (ref.anchor IS NULL OR ref.anchor='raw') DESC,ref.ref_order LIMIT 1`;

export async function readGraphPhotoOriginal(db: Pick<pg.PoolClient, 'query'>, userId: string, id: string) {
  const { rows: [original] } = await db.query<{resource_id: string; object_version: string | null}>(`
    SELECT photo.* FROM content_assets a CROSS JOIN LATERAL (${originalSql}) photo
    WHERE a.user_id=$1 AND a.content_asset_id=$2 AND a.state='active' AND a.asset_kind='image'`, [userId, id]);
  return original;
}

export async function acceptsGraphOutline(db: Pick<pg.PoolClient, 'query'>, userId: string, id: string, kind: string) {
  if (kind === 'image') return !await readGraphPhotoOriginal(db, userId, id);
  if (kind !== 'file') return true;
  const result = await db.query(`SELECT 1 FROM content_assets a
    WHERE a.user_id=$1 AND a.content_asset_id=$2 AND NOT ${documentImportSql('a')}`, [userId, id]);
  return Boolean(result.rowCount);
}

export async function assetBodyExceedsIndexLimit(db: Pick<pg.PoolClient, 'query'>, config: AppConfig,
  userId: string, id: string, chars: number, documentImport: boolean) {
  if (documentImport) return chars > CONTENT_ASSET_PART_MAX_CHARS;
  if (chars <= config.rag.plainTextMaxChars) return false;
  if (chars > CONTENT_ASSET_PART_MAX_CHARS || !config.assetGraphEnabled) return true;
  return !await readGraphPhotoOriginal(db, userId, id);
}
export async function markGraphSource(tx: pg.PoolClient, scope: Scope, eventId: string, source: Omit<GraphSource, 'session' | 'method'>) {
  if (!scope.sessionId)
    return;
  await tx.query(`UPDATE content_events SET graph_source=$3::jsonb,graph_due_at=now()
  WHERE user_id=$1 AND event_id=$2 AND graph_source IS NULL`, [scope.userId, eventId, JSON.stringify({ ...source, session: scope.sessionId, method: scope.authMethod ?? 'bearer' })]);
}
