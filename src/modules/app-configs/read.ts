import type pg from 'pg';
import type { JsonValue } from './model.js';

export async function readPublicConfigs(db: pg.Pool | pg.PoolClient, keys?: readonly string[]) {
  const { rows } = await db.query<{ key: string; value: JsonValue }>(
    `SELECT key, value FROM app_configs WHERE published AND deleted_at IS NULL AND access_scope='public'
     ${keys ? 'AND key=ANY($1::text[])' : ''} ORDER BY key`, keys ? [keys] : [],
  );
  return Object.fromEntries(rows.map(({ key, value }) => [key, value]));
}
