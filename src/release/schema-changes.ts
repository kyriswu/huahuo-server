import type pg from 'pg';
import { buildDropEmptyTable, canDropEmptyTable } from './drop-empty-table.js';

interface Column {
  number: number;
  name: string;
  type: string;
  required: boolean;
  default: string | null;
}
export interface Relation {
  oid: string;
  name: string;
  columns: Column[];
  constraints: string[];
}

/** Snapshot the same isolated PostgreSQL database on both sides of the upgrade. */
export async function readSchema(pool: pg.Pool): Promise<Relation[]> {
  const { rows } = await pool.query<Relation>(`
    SELECT c.oid::text AS oid, format('%I.%I', n.nspname, c.relname) AS name,
      ARRAY(SELECT pg_get_constraintdef(con.oid)
        FROM pg_constraint con WHERE con.conrelid=c.oid AND con.contype IN ('c','u','p','x')
        ORDER BY 1) AS constraints,
      COALESCE((SELECT jsonb_agg(jsonb_build_object(
        'number', a.attnum, 'name', a.attname, 'type', format_type(a.atttypid, a.atttypmod),
        'required', a.attnotnull,
        'default', CASE WHEN a.attidentity <> '' THEN 'identity:' || a.attidentity::text
          ELSE pg_get_expr(d.adbin, d.adrelid) END) ORDER BY a.attnum)
        FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
        WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped), '[]') AS columns
    FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
    WHERE c.relkind IN ('r','p') AND left(n.nspname,3)<>'pg_' AND n.nspname<>'information_schema'
    ORDER BY n.nspname, c.relname`);
  return rows;
}

export function schemaChanges(before: readonly Relation[], after: readonly Relation[]): string[] {
  const current = new Map(after.map(table => [table.oid, table]));
  const changes: string[] = [];
  for (const table of before) {
    const target = current.get(table.oid);
    if (!target) { changes.push(`Removed table ${table.name}`); continue; }
    if (table.name !== target.name) changes.push(`Renamed table ${table.name} → ${target.name}`);
    const columns = new Map(target.columns.map(column => [column.number, column]));
    const previousNumbers = new Set(table.columns.map(column => column.number));
    for (const column of table.columns) {
      const next = columns.get(column.number);
      const name = `${table.name}.${column.name}`;
      if (!next) { changes.push(`Removed column ${name}`); continue; }
      if (column.name !== next.name) changes.push(`Renamed column ${name} → ${next.name}`);
      if (column.type !== next.type) changes.push(`Changed column type ${name}: ${column.type} → ${next.type}`);
      if (!column.required && next.required) changes.push(`Required column ${name}`);
      if (column.default !== next.default) changes.push(`Changed column default ${name}`);
    }
    for (const column of target.columns) {
      if (!previousNumbers.has(column.number) && column.required && column.default === null) {
        changes.push(`Added required column without default ${target.name}.${column.name}`);
      }
    }
    if (target.constraints.some(constraint => !table.constraints.includes(constraint))) {
      changes.push(`Added or changed a constraint on ${target.name}`);
    }
  }
  return changes;
}

/** Only a complete, standalone template can account for a baseline table. */
export function guardedDropTargets(before: readonly Relation[]) {
  const targets = new Map<string, Relation>();
  for (const relation of before) {
    const table = /^public\.("?)([^"]+)\1$/.exec(relation.name)?.[2];
    if (table && canDropEmptyTable(table)) {
      targets.set(buildDropEmptyTable(table).migrationSql.trim(), relation);
    }
  }
  return (sql: string) => targets.get(sql.replaceAll('\r\n', '\n').trim());
}

export function assertGuardedDrops(
  before: readonly Relation[], after: readonly Relation[], guarded: ReadonlySet<string>,
): void {
  const remaining = new Set(after.map(table => table.oid));
  if (before.some(table => !remaining.has(table.oid) && !guarded.has(table.oid))) {
    throw new Error('RELEASE_DROP_TABLE_GUARD_REQUIRED');
  }
}
