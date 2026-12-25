import type pg from 'pg';
import type { Scope } from '../identity/store.js';
export type GraphSourceInput = { part: 'outline' | 'raw'; version: string };
export type GraphSource = GraphSourceInput & {
  session: string;
  method: 'bearer' | 'cookie';
  invalidExtractionAttempts?: number;
  invalidSelectionAttempts?: number;
};

export function graphEligibleAssetSql(asset: 'a' | 'neighbor') {
  return `${asset}.state='active' AND NOT ${asset}.default_asset_unedited AND ${asset}.asset_kind<>'file'`;
}

export function acceptsGraphOutline(kind: string) {
  return kind !== 'image' && kind !== 'file';
}

export async function markGraphSource(tx: pg.PoolClient, scope: Scope, eventId: string, source: GraphSourceInput) {
  if (!scope.sessionId)
    return;
  await tx.query(`UPDATE content_events SET graph_source=$3::jsonb,graph_due_at=now()
  WHERE user_id=$1 AND event_id=$2 AND graph_source IS NULL`, [scope.userId, eventId, JSON.stringify({ ...source, session: scope.sessionId, method: scope.authMethod ?? 'bearer' })]);
}
