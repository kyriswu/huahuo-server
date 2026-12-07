import { randomUUID } from 'node:crypto';
import type pg from 'pg';

export async function advanceContentCursor(tx: pg.PoolClient, userId: string, kind: string, id: string, change: string,
  tombstone: boolean, revisionId: string | null, version: number | null, previousRevisionId: string | null, previousVersion: number | null) {
  await tx.query('INSERT INTO account_content_state(user_id) VALUES($1) ON CONFLICT DO NOTHING', [userId]);
  const result = await tx.query<{ next_cursor: string }>(
    'UPDATE account_content_state SET next_cursor=next_cursor+1,updated_at=now() WHERE user_id=$1 RETURNING next_cursor', [userId]);
  const cursor = String(result.rows[0]!.next_cursor), eventId = randomUUID(), operationId = randomUUID();
  await tx.query(`INSERT INTO content_events(event_id,user_id,cursor,operation_id,object_kind,object_id,change_type,tombstone,revision_id)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [eventId,userId,cursor,operationId,kind,id,change,tombstone,revisionId]);
  return {
    eventId,cursor,operationId,occurredAt:new Date().toISOString(),objectKind:kind,objectId:id,changeType:change,tombstone,
    resourcePinDelta:{added:[],released:[]},
    ...(revisionId ? {revisionId} : {}), ...(previousRevisionId ? {previousRevisionId} : {}),
    ...(version !== null ? {version} : {}), ...(previousVersion !== null ? {previousVersion} : {}),
  };
}
