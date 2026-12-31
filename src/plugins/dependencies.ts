import pg from 'pg';
import { Redis } from 'ioredis';
import { drizzle } from 'drizzle-orm/node-postgres';
import { resolve } from 'node:path';
import { schemaMigrations } from '../db/schema.js';
import { isMigrationHistoryReady, loadMigrationFiles } from '../db/migration-files.js';
import type { AppConfig } from '../config/config.js';
export interface DependencyHealth { postgres: boolean; schema: boolean; redisCache: boolean; redisQueue: boolean; }
export interface Dependencies {
  pool?: pg.Pool;
  cache?: Pick<Redis, 'get' | 'set'> & Partial<Pick<Redis, 'del' | 'getdel' | 'mget' | 'eval' | 'multi' | 'hgetall'>>;
  bearerCache?: Redis;
  check(): Promise<DependencyHealth>;
  close(): Promise<void>;
}
export const isReady = (h: DependencyHealth) => Object.values(h).every(Boolean);
export function poolFor(config: AppConfig) {
  return new pg.Pool({ connectionString: config.databaseUrl, ssl: config.ssl, max: config.poolMax,
    connectionTimeoutMillis: 2000, statement_timeout: config.statementTimeout, query_timeout: config.statementTimeout + 500,
    application_name: `huahuo-${config.role}` });
}
export function createDependencies(config: AppConfig, migrationDirectory = resolve('migrations')): Dependencies {
  const migrations = loadMigrationFiles(migrationDirectory);
  const pool = poolFor(config);
  // Errors are converted to dependency status; never log URL-bearing driver errors.
  pool.on('error', () => undefined);
  const db = drizzle(pool);
  const redis = (url: string) => {
    const client = new Redis(url, { maxRetriesPerRequest: 1, enableOfflineQueue: false, autoResendUnfulfilledCommands: false,
      connectTimeout: 1500, commandTimeout: 2000, retryStrategy: times => Math.min(times * 200, 2000) });
    client.on('error', () => undefined);
    return client;
  };
  const cache = redis(config.redisCacheUrl), queue = redis(config.redisQueueUrl);
  const bearerCache = config.role === 'api-server' ? new Redis(config.redisCacheUrl, {
    enableOfflineQueue: false, autoResendUnfulfilledCommands: false, maxRetriesPerRequest: 0,
    connectTimeout: 500, commandTimeout: 100, retryStrategy: times => Math.min(times * 200, 2000),
  }) : undefined;
  bearerCache?.on('error', () => undefined);
  let pending: Promise<DependencyHealth> | undefined;
  return {
    pool,
    cache,
    ...(bearerCache ? { bearerCache } : {}),
    check() {
      // Coalesce probes to avoid opening many simultaneous pool queries during outages.
      pending ??= (async () => {
        const [pgResult, schemaResult, cacheResult, queueResult] = await Promise.allSettled([
          pool.query('SELECT 1'),
          db.select({ version: schemaMigrations.version, checksum: schemaMigrations.checksum }).from(schemaMigrations),
          cache.ping(), queue.ping(),
        ]);
        return { postgres: pgResult.status === 'fulfilled',
          schema: schemaResult.status === 'fulfilled'
            && isMigrationHistoryReady(migrations, schemaResult.value, config.schemaMinVersion),
          redisCache: cacheResult.status === 'fulfilled' && cacheResult.value === 'PONG',
          redisQueue: queueResult.status === 'fulfilled' && queueResult.value === 'PONG' };
      })().finally(() => { pending = undefined; });
      return pending;
    },
    async close() { bearerCache?.disconnect(); cache.disconnect(); queue.disconnect(); await pool.end(); },
  };
}
