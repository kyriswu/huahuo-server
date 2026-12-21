import type pg from 'pg';
import { activeSessionSql, DomainError, type Scope } from '../identity/store.js';
import { assetFilterConfigKeys } from './content-asset-list.js';

const ttlMs = 3_000;
const maxAccounts = 128;

// Cache card data only. Resource access and request envelopes are resolved per request.
export class HomePageCache<T> {
  private readonly entries = new Map<string, { version: string; expires: number; page: Promise<T> }>();

  async read(pool: pg.Pool, scope: Scope, load: () => Promise<T>): Promise<T> {
    // Every caller checks its own session, including callers joining an in-flight read.
    // pool.query releases the connection before the caller waits for another request.
    const { rows: [row] } = await pool.query<{ version: string }>(`
      SELECT json_build_array(
        coalesce((SELECT next_cursor FROM account_content_state WHERE user_id=$2), 0),
        ARRAY(SELECT key || ':' || revision FROM app_configs
              WHERE key=ANY($3::text[]) AND published AND access_scope='public' AND deleted_at IS NULL
              ORDER BY key)
      )::text AS version FROM (${activeSessionSql}) session`,
    [scope.sessionId, scope.userId, assetFilterConfigKeys]);
    if (!row) throw new DomainError(401, 'AUTH_SESSION_EXPIRED');

    const now = performance.now();
    const current = this.entries.get(scope.userId);
    if (current && current.version === row.version && current.expires > now) return current.page;

    const entry = { version: row.version, expires: Infinity, page: load() };
    this.entries.delete(scope.userId);
    this.entries.set(scope.userId, entry);
    if (this.entries.size > maxAccounts) this.entries.delete(this.entries.keys().next().value!);
    try {
      const page = await entry.page;
      entry.expires = now + ttlMs;
      return page;
    } catch (error) {
      if (this.entries.get(scope.userId) === entry) this.entries.delete(scope.userId);
      throw error;
    }
  }
}
