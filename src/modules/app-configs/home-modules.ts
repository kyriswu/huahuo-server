import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../config/config.js';
import { releaseCachePrefix } from '../../lib/cache-namespace.js';
import type { PgEvents } from '../../lib/pg-events.js';
import type { Dependencies } from '../../plugins/dependencies.js';
import { afterCommit, DomainError } from '../identity/store.js';
import { sampleConfig, type RandomFields } from './random-fields.js';
import { publicConfigRows, samplePublicConfigs } from './read.js';
import type { JsonValue } from './model.js';

export const assetFilterConfigKeys = ['home_asset_filter', 'asset_source_filter'] as const;
const sharedConfigKeys = new Set([
  'homeBanner', 'knowledgeGraph', 'home_filter', ...assetFilterConfigKeys,
  'agent_info', 'ai_chat_tag', 'androidAppUpdate', 'customerService', 'userManual', 'ota',
]);
export const isHomeModule = (key: string) => sharedConfigKeys.has(key);
type Visibility = 'authenticated' | 'public';
type Publication = { stamp: string; scope: Visibility; value: JsonValue; random_fields: RandomFields | null };
type Entry = { marker: string; publication: Publication | null };
const lifetime = 86_400;
const publicCatalog = ':public-catalog';

export class HomeModules {
  private readonly observed = new Map<string, string | null>();
  private readonly pending = new Map<string, Promise<Publication | null>>();
  private catalog?: { marker: string; rows: Awaited<ReturnType<typeof publicConfigRows>> };
  private catalogLoad?: { marker: string; rows: ReturnType<typeof publicConfigRows> };
  private generation = 0;
  private nextWarning = 0;
  private readonly prefix: string;
  private readonly markerPrefix: string;

  constructor(private readonly pool: pg.Pool, config: AppConfig, private readonly redis: NonNullable<Dependencies['cache']>,
    private readonly events?: PgEvents, private readonly logger?: Pick<FastifyBaseLogger, 'warn'>) {
    this.prefix = releaseCachePrefix(config) + ':home-module:v2:';
    this.markerPrefix = `${config.queuePrefix}:home-module-change:v1:`;
  }

  async listen() {
    await this.events?.subscribe('home_module_changes', null, key => {
      this.catalog = undefined;
      this.catalogLoad = undefined;
      if (key && !isHomeModule(key)) return;
      this.generation++;
      if (key) this.observed.delete(key);
      else this.observed.clear(); // Reconnected. Notifications may have been missed.
    });
  }

  invalidateAfterCommit(tx: pg.PoolClient, key: string) {
    afterCommit(tx, async () => {
      const markers = isHomeModule(key) ? [key, publicCatalog] : [publicCatalog];
      try { await Promise.all(markers.map(k => this.redis.set(this.markerPrefix + k, randomUUID(), 'EX', lifetime))); }
      catch { this.warn(); } // Committed changes also reach listeners through PostgreSQL.
    });
  }

  // The unfiltered response includes newly published keys. Keep a single public
  // snapshot per process and never retain the result of a random draw.
  async publicCatalog() {
    if (!this.events?.listening) return samplePublicConfigs(await publicConfigRows(this.pool));
    const marker = await this.marker(publicCatalog).catch(() => { this.warn(); return null; });
    if (!marker || !this.events.listening) return samplePublicConfigs(await publicConfigRows(this.pool));
    if (this.catalog?.marker === marker) return samplePublicConfigs(this.catalog.rows);
    if (this.catalogLoad?.marker === marker) return samplePublicConfigs(await this.catalogLoad.rows);
    const load = { marker, rows: publicConfigRows(this.pool) };
    this.catalogLoad = load;
    try {
      const rows = await load.rows;
      if (this.catalogLoad === load && this.events.listening) this.catalog = { marker, rows };
      return samplePublicConfigs(rows);
    } finally {
      if (this.catalogLoad === load) this.catalogLoad = undefined;
    }
  }

  private warn() {
    if (!this.logger || Date.now() < this.nextWarning) return;
    this.nextWarning = Date.now() + 60_000;
    this.logger.warn({event: 'home_module.cache_fallback'}, 'Home module cache unavailable or invalid');
  }

  private async marker(key: string) {
    const name = this.markerPrefix + key;
    const existing = await this.redis.get(name);
    if (existing) return existing;
    const fresh = randomUUID();
    return await this.redis.set(name, fresh, 'EX', lifetime, 'NX') ? fresh : await this.redis.get(name);
  }

  async published(key: string): Promise<Publication | null> {
    const name = this.prefix + key;
    let marker: string | null = null, cached: Entry | undefined;
    try {
      const [current, raw] = await Promise.all([this.marker(key), this.redis.get(name)]);
      marker = current;
      if (raw) {
        const data = JSON.parse(raw) as Entry;
        const p = data?.publication;
        if (typeof data?.marker === 'string' && (p === null || (typeof p?.stamp === 'string'
          && (p.scope === 'authenticated' || p.scope === 'public') && Object.hasOwn(p, 'value')))) cached = data;
        else this.warn();
      }
    } catch { this.warn(); }

    // A writer may finish between a cache miss and its fill. The marker prevents that old
    // fill from becoming valid after the admin request returns, even across release versions.
    const stamp = cached?.publication?.stamp ?? null;
    if (cached && marker === cached.marker && this.events?.listening && this.observed.get(key) === stamp)
      return cached.publication;
    const generation = this.generation;
    if (!this.events?.listening) return this.load(key, cached, marker, generation, false);
    const id = JSON.stringify([key, marker, generation]);
    const pending = this.pending.get(id);
    if (pending) return pending;
    const result = this.load(key, cached, marker, generation, true);
    this.pending.set(id, result);
    try { return await result; }
    finally { this.pending.delete(id); }
  }

  private async load(key: string, cached: Entry | undefined, marker: string | null, generation: number, listening: boolean) {
    const stamp = cached?.publication?.stamp ?? null;
    const { rows: [row] } = await this.pool.query<Publication>(`SELECT xmin::text || ':' || revision AS stamp, access_scope AS scope,
      CASE WHEN xmin::text || ':' || revision IS DISTINCT FROM $2 THEN value END AS value,
      CASE WHEN xmin::text || ':' || revision IS DISTINCT FROM $2 THEN random_fields END AS random_fields FROM app_configs
      WHERE key=$1 AND published AND deleted_at IS NULL`, [key, stamp]);
    const publication = row && cached?.publication?.stamp === row.stamp ? cached.publication : row ?? null;
    if (listening && this.events?.listening && this.generation === generation) this.observed.set(key, publication?.stamp ?? null);
    if (marker && (!cached || marker !== cached.marker || (publication?.stamp ?? null) !== stamp)) {
      try { await this.redis.set(this.prefix + key, JSON.stringify({ marker, publication }), 'EX', publication ? lifetime : 60); }
      catch { this.warn(); }
    }
    return publication;
  }

  // Cache published rules and the snapshot together. Even a hot cache hit needs a fresh draw.
  async publicResponse(keys: readonly string[]) {
    const values = await Promise.all(keys.map(key => this.published(key)));
    return samplePublicConfigs(keys.flatMap((key, i) => {
      const row = values[i];
      return row?.scope === 'public' ? [{ key, value: row.value, random_fields: row.random_fields }] : [];
    }));
  }

  async publicValues(keys: readonly string[]): Promise<Record<string, JsonValue>> {
    return (await this.publicResponse(keys)).data;
  }

  async read(key: string, scope: Visibility): Promise<Record<string, JsonValue>> {
    const row = await this.published(key);
    if (row?.scope !== scope) throw new DomainError(404, 'APP_CONFIG_NOT_FOUND');
    return { [key]: sampleConfig(row.value, row.random_fields) };
  }
}
