import type pg from 'pg';

// Only exact, public invalidation names may cross the database/HTTP boundary.
// No private IDs or arbitrary database notification payloads reach the SSE body.
const names = ['assets.changed', 'resync'] as const;
export type AppEvent = (typeof names)[number];

export function isAppEvent(value: string): value is AppEvent {
  return names.some(name => name === value);
}

/** Publish alongside a business write. PostgreSQL suppresses duplicates within
 * the transaction, drops notices on rollback, and delivers only after commit.
 * Asset cursor writes inline the same expression to avoid another SQL round trip. */
export async function publishAppEvent(tx: pg.PoolClient, userId: string, event: AppEvent) {
  await tx.query("SELECT pg_notify('app_events', $1::uuid::text || ':' || $2::text)", [userId, event]);
}
