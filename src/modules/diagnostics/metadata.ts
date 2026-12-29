import type pg from 'pg';

export interface MetadataQuery {
  table: string;
  columns: string[];
  filters: { column: string; value: string }[];
  count: boolean;
}
export interface MetadataScope {
  user: string;
  from: number;
  to: number;
  logDate: string;
}
const identifier = /^[a-z][a-z0-9_]{0,62}$/;
const times = ['created_at', 'uploaded_at', 'accepted_at', 'updated_at', 'log_date'];
// An ordinary grant on a new content-bearing text column should never make that text model-visible.
const metadataName =
  /^(?:id|user_id|task_id|asset_id|resource_id|trace_id|status|state|kind|type|part|usage|asset_kind|error_code|created_at|updated_at|uploaded_at|accepted_at|finished_at|expires_at|log_date|[a-z][a-z0-9_]*_(?:count|bytes|duration_ms|status|state|kind|code))$/;
const scalarTypes = new Set([
  'uuid',
  'text',
  'varchar',
  'bpchar',
  'bool',
  'int2',
  'int4',
  'int8',
  'numeric',
  'date',
  'timestamptz',
  'timestamp',
]);
export async function readMetadata(
  client: Pick<pg.PoolClient, 'query'>,
  input: MetadataQuery,
  scope?: MetadataScope,
) {
  const { rows } = await client.query<{ table_name: string; column_name: string; typname: string }>(
    [
      'SELECT c.relname AS table_name,a.attname AS column_name,t.typname',
      'FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace',
      'JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid JOIN pg_catalog.pg_type t ON t.oid=a.atttypid',
      "WHERE n.nspname='public' AND c.relkind IN ('r','p') AND a.attnum>0 AND NOT a.attisdropped",
      "AND has_column_privilege(current_user,c.oid,a.attnum,'SELECT') ORDER BY c.relname,a.attnum",
    ].join(' '),
  );
  const catalog = new Map<string, Map<string, string>>();
  for (const row of rows) {
    if (!identifier.test(row.table_name) || !identifier.test(row.column_name)) continue;
    const columns = catalog.get(row.table_name) ?? new Map<string, string>();
    columns.set(row.column_name, row.typname);
    catalog.set(row.table_name, columns);
  }
  const tables = new Map<string, { time: string; columns: string[] }>();
  for (const [table, columns] of catalog) {
    const time = times.find(
      (col) => columns.has(col) && ['date', 'timestamp', 'timestamptz'].includes(columns.get(col)!),
    );
    if (columns.get('user_id') !== 'uuid' || !time) continue;
    const visible = [...columns]
      .filter(([name, type]) => metadataName.test(name) && scalarTypes.has(type))
      .map(([name]) => name);
    if (visible.length) tables.set(table, { time, columns: visible });
  }
  if (!input.table)
    return (
      '已授权、可按账号和时间查询的测试业务字段：\n' +
      [...tables].map(([table, v]) => table + '(' + v.columns.join(', ') + ')').join('\n')
    );
  const entry = tables.get(input.table);
  if (
    !entry ||
    !scope ||
    !Number.isFinite(scope.from) ||
    !Number.isFinite(scope.to) ||
    scope.to <= scope.from ||
    scope.to - scope.from > 86_400_000
  )
    return '此表没有已核实的可读账号和时间范围。';
  const columns = input.columns.length ? [...new Set(input.columns)] : entry.columns.slice(0, 8);
  if (
    !columns.every((col) => entry.columns.includes(col)) ||
    !input.filters.every((f) => entry.columns.includes(f.column))
  )
    return '请求的字段不在可读目录。';
  const day = entry.time === 'log_date';
  const params: unknown[] = day
    ? [scope.user, scope.logDate]
    : [scope.user, new Date(scope.from), new Date(scope.to)];
  // Identifiers come exclusively from catalog membership. All filter values are bound parameters.
  const q = (s: string) => '"' + s + '"';
  const where = [
    '"user_id"=$1',
    ...(day ? [q(entry.time) + '=$2::date'] : [q(entry.time) + '>=$2', q(entry.time) + '<$3']),
  ];
  for (const f of input.filters) {
    params.push(f.value);
    where.push(q(f.column) + '::text=$' + params.length);
  }
  const sql =
    'SELECT ' +
    (input.count ? 'count(*)::text AS total' : columns.map(q).join(', ')) +
    ' FROM public.' +
    q(input.table) +
    ' WHERE ' +
    where.join(' AND ') +
    (input.count ? '' : ' ORDER BY ' + q(entry.time) + ' DESC LIMIT 20');
  const result = await client.query(sql, params);
  if (input.count)
    return '同一登记账号、该时间窗和筛选条件中的 ' + input.table + ' 记录共有 ' + result.rows[0].total + ' 条。';
  if (!result.rows.length) return '同一登记账号的该时间窗和条件下未找到记录。';
  return (
    '同一登记账号和时间窗的业务记录（最多 20 条，单凭同日不能证明与事件一一对应）：\n' +
    result.rows
      .map((row) =>
        columns
          .map(
            (c) =>
              c + '=' + (row[c] instanceof Date ? row[c].toISOString() : String(row[c] ?? '')).slice(0, 180),
          )
          .join(' '),
      )
      .join('\n')
  );
}
