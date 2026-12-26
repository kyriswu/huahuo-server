import type pg from 'pg';

export function validateAssertionSql(sql: string): void {
  if (!sql.trim() || Buffer.byteLength(sql) > 128 * 1024) throw new Error('RELEASE_DB_ASSERTIONS_INVALID');
}

/** Run one reviewed SELECT without allowing a second statement or a database write. */
export async function assertDatabaseConditions(client: pg.PoolClient, sql: string, statementTimeout: number): Promise<number> {
  validateAssertionSql(sql);
  await client.query('BEGIN READ ONLY');
  try {
    await client.query("SELECT set_config('statement_timeout', $1, true), set_config('lock_timeout', '3000', true)",
      [String(Math.min(statementTimeout, 30000))]);
    const result = await client.query<{ check_name: string; ok: boolean }>({ name: 'release-assertions', text: sql });
    if (result.command !== 'SELECT' || result.rows.length < 1 || result.rows.length > 200
      || result.fields.length !== 2 || result.fields[0]?.name !== 'check_name' || result.fields[1]?.name !== 'ok'
      || result.rows.some(row => typeof row.check_name !== 'string' || !/^[a-z][a-z0-9_]{0,79}$/.test(row.check_name) || row.ok !== true)
      || new Set(result.rows.map(row => row.check_name)).size !== result.rows.length) {
      throw new Error('RELEASE_DB_ASSERTION_FAILED');
    }
    return result.rows.length;
  } finally {
    await client.query('ROLLBACK');
  }
}
