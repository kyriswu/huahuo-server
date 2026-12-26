import { randomUUID } from 'node:crypto';
import type pg from 'pg';

export function contentAssetEtag(id: string, version: number) {
  return `"content-asset-${id}-${version}"`;
}

// Advance the asset revision for metadata-only changes.
export async function advanceContentAssetMetadataRevision(tx: pg.PoolClient, userId: string, id: string,
  asset: { content_asset_revision: string; content_asset_revision_id: string }) {
  const previous = Number(asset.content_asset_revision), version = previous + 1;
  const revision = randomUUID(), etag = contentAssetEtag(id, version);
  await tx.query(`UPDATE content_assets SET content_asset_revision=content_asset_revision+1,
    content_asset_revision_id=$2,etag=$3,updated_at=now() WHERE content_asset_id=$1 AND user_id=$4`,
  [id, revision, etag, userId]);
  await advanceContentCursor(tx, userId, 'content_asset', id, 'updated', false, revision, version, asset.content_asset_revision_id, previous);
  return etag;
}

export async function advanceContentCursor(tx: pg.PoolClient, userId: string, kind: string, id: string, change: string,
  tombstone: boolean, revisionId: string | null, version: number | null, previousRevisionId: string | null, previousVersion: number | null) {
  await tx.query('INSERT INTO account_content_state(user_id) VALUES($1) ON CONFLICT DO NOTHING', [userId]);
  const result = await tx.query<{ next_cursor: string }>(
    'UPDATE account_content_state SET next_cursor=next_cursor+1,updated_at=now() WHERE user_id=$1 RETURNING next_cursor', [userId]);
  const cursor = String(result.rows[0]!.next_cursor), eventId = randomUUID(), operationId = randomUUID();
  await tx.query(`INSERT INTO content_events(event_id,user_id,cursor,operation_id,object_kind,object_id,change_type,tombstone,revision_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)
    RETURNING CASE WHEN object_kind='content_asset' THEN pg_notify('app_events',user_id::text || ':assets.changed') END,
      CASE WHEN object_kind='content_asset' THEN pg_notify('asset_read_changes',
        user_id::text || ':' || object_id::text || CASE WHEN revision_id IS NULL THEN ':tags' ELSE '' END) END`, [eventId,userId,cursor,operationId,kind,id,change,tombstone,revisionId]);
  return {
    eventId,cursor,operationId,occurredAt:new Date().toISOString(),objectKind:kind,objectId:id,changeType:change,tombstone,
    resourcePinDelta:{added:[],released:[]},
    ...(revisionId ? {revisionId} : {}), ...(previousRevisionId ? {previousRevisionId} : {}),
    ...(version !== null ? {version} : {}), ...(previousVersion !== null ? {previousVersion} : {}),
  };
}
