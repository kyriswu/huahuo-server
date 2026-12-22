import { requestWindows } from '../../../src/modules/diagnostics/request-windows.js';
import { describe, it, expect, vi } from 'vitest';
import { readMetadata } from '../../../src/modules/diagnostics/metadata.js';
import { redact } from '../../../src/modules/diagnostics/log-text.js';
import type pg from 'pg';
describe('readable investigation metadata', () => {
  const scope = { user: 'fixture', from: 1, to: 60000, logDate: '2026-12-22' };
  function pool() {
    const columns = [
      ['user_id', 'uuid'],
      ['created_at', 'timestamptz'],
      ['state', 'text'],
      ['body', 'text'],
    ];
    const query = vi
      .fn()
      .mockResolvedValueOnce({
        rows: columns.map(([column_name, typname]) => ({ table_name: 'jobs', column_name, typname })),
      })
      .mockResolvedValue({ rows: [{ total: '3' }] });
    return { query, client: { query } as unknown as Pick<pg.PoolClient, 'query'> };
  }
  it('discovers granted metadata, binds user and date, and keeps filter values out of SQL', async () => {
    const options = { table: '', columns: [], filters: [], count: false },
      one = pool();
    expect(await readMetadata(one.client, options)).toContain('jobs(created_at, state)');
    const two = pool(),
      value = "failed' OR true";
    expect(
      await readMetadata(
        two.client,
        { ...options, table: 'jobs', filters: [{ column: 'state', value }], count: true },
        scope,
      ),
    ).toContain('3 条');
    const [sql, params] = two.query.mock.calls[1]!;
    expect(sql).toContain('"user_id"=$1');
    expect(sql).not.toContain(value);
    expect(params).toEqual(['fixture', new Date(1), new Date(60000), value]);
    for (const columns of [['body'], ['state;select']]) {
      const db = pool();
      await readMetadata(db.client, { ...options, table: 'jobs', columns }, scope);
      expect(db.query).toHaveBeenCalledTimes(1);
    }
  });
  it('keeps repository paths readable while removing private absolute paths', () => {
    expect(redact('lib/features/home/data/repository.dart:42')).toBe('lib/features/home/data/repository.dart:42');
    expect(redact('本机 /Users/example/home/data/log.txt')).not.toContain('example');
  });
});

it('checks bounded Loki counts only for a timestamped error and a route seen in real source', () => {
  const steps = [
    { tool: 'searchFile', input: '', result: '2026-12-22 09:04 打开页面。10:18 收到 HTTP 503。11:12 返回首页。' },
    { tool: 'readCode', input: 'server', result: "app.post('/api/v1/documents',{});" },
  ];
  const found = requestWindows(steps, 'POST /api/v1/documents 返回了 503。');
  expect(found?.calls).toHaveLength(2);
  expect(found?.note).toContain('时区');
  expect(found?.calls[0]).toMatchObject({
    tool: 'searchRequests',
    args: { route: '/api/v1/documents', at: '2026-12-22T10:18:00+08:00', status: 503 },
  });
  expect(requestWindows(steps, '/api/v1/elsewhere 返回了 503')).toBeUndefined();
  expect(
    requestWindows([...steps, { tool: 'searchRequests', input: '', result: '0' }], '/api/v1/documents 503'),
  ).toBeUndefined();
});
