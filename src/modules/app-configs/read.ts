import type pg from 'pg';
import type { JsonValue } from './model.js';
import { sampleConfig, type RandomFields } from './random-fields.js';

type Database = pg.Pool | pg.PoolClient;

type PublishedConfig = { key: string; value: JsonValue; random_fields: RandomFields | null };

export async function publicConfigRows(db: Database, keys?: readonly string[]) {
  const { rows } = await db.query<PublishedConfig>(
    `SELECT key, value, random_fields FROM app_configs WHERE published AND deleted_at IS NULL AND access_scope='public'
     ${keys ? 'AND key=ANY($1::text[])' : ''} ORDER BY key`, keys ? [keys] : [],
  );
  return rows;
}

export async function publicConfigResponse(db: Database, keys?: readonly string[]) {
  return samplePublicConfigs(await publicConfigRows(db, keys));
}

export function samplePublicConfigs(rows: PublishedConfig[]) {
  return {
    data: Object.fromEntries(rows.map(row => [row.key, sampleConfig(row.value, row.random_fields)])),
    cacheable: rows.every(row => !row.random_fields),
  };
}

export async function readPublicConfigs(db: Database, keys?: readonly string[]) {
  return (await publicConfigResponse(db, keys)).data;
}
