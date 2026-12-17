import type pg from 'pg';
import type { Scope } from '../identity/store.js';
import { documentImportSql } from './file-formats.js';
import { readPhotoOriginalIdentity } from './photo-gallery.js';
export type GraphSourceInput =
  | { part: 'outline'; revision: string; run: string }
  | { part: 'raw'; revision: string; photoIdentity: string };
export type GraphSource = GraphSourceInput & {
  session: string;
  method: 'bearer' | 'cookie';
};

export function graphEligibleAssetSql(asset: Parameters<typeof documentImportSql>[0]) {
  return `${asset}.state='active' AND NOT ${documentImportSql(asset)}`;
}

export async function acceptsGraphOutline(db: Pick<pg.PoolClient, 'query'>, userId: string, id: string, kind: string) {
  if (kind === 'image') return false;
  if (kind !== 'file') return true;
  const result = await db.query(`SELECT 1 FROM content_assets a
    WHERE a.user_id=$1 AND a.content_asset_id=$2 AND ${graphEligibleAssetSql('a')}`, [userId, id]);
  return Boolean(result.rowCount);
}

export async function markGraphSource(tx: pg.PoolClient, scope: Scope, eventId: string, source: GraphSourceInput) {
  if (!scope.sessionId)
    return;
  await tx.query(`UPDATE content_events SET graph_source=$3::jsonb,graph_due_at=now()
  WHERE user_id=$1 AND event_id=$2 AND graph_source IS NULL`, [scope.userId, eventId, JSON.stringify({ ...source, session: scope.sessionId, method: scope.authMethod ?? 'bearer' })]);
}

export async function markPhotoGraphSource(tx: pg.PoolClient, scope: Scope, eventId: string,
  assetId: string, revision: string, resourceIds: readonly string[]) {
  const original = await readPhotoOriginalIdentity(tx, scope.userId, assetId);
  if (original && original.ids.length === resourceIds.length && original.ids.every((id,i) => id === resourceIds[i]))
    await markGraphSource(tx, scope, eventId, {part:'raw', revision, photoIdentity:original.identity});
}
