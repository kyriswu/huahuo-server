import type pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../config/config.js';
import { releaseCachePrefix } from '../../lib/cache-namespace.js';
import { digest } from '../../lib/crypto.js';
import type { Dependencies } from '../../plugins/dependencies.js';
import { afterCommit, type Scope } from '../identity/store.js';

const lifetime = 7 * 24 * 60 * 60;
const maxEntryBytes = 256 * 1024;
const slotsPerView = 8;
const assetViews = ['parts:raw','parts:all','parts:outline','parts:germination','transcript-detail','transcript-text','asset-tags'] as const;
type View = typeof assetViews[number] | 'tag-page';
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export type CachedAssetRead<T> = (tx: pg.PoolClient, stamp: string | undefined, load: () => Promise<T>) => Promise<T>;

/** Cache only saved payloads. The caller still checks the current owner and the
 * existing database change marker before using a value. A failed eviction or
 * an older reader finishing after a write cannot make stale data authoritative. */
export class AssetReadCache {
  private readonly prefix: string;
  private nextWarning = 0;

  constructor(config: AppConfig, private readonly redis: NonNullable<Dependencies['cache']>,
    private readonly logger?: Pick<FastifyBaseLogger, 'warn'>) {
    this.prefix = releaseCachePrefix(config) + ':asset-reads:v1:';
  }

  private warn() {
    if (!this.logger || Date.now() < this.nextWarning) return;
    this.nextWarning = Date.now() + 60_000;
    this.logger.warn({event: 'asset_read.cache_fallback'}, 'Saved asset cache unavailable or invalid');
  }

  private address(userId: string, view: View, identity: string) {
    const query = digest(JSON.stringify([userId, view, identity]));
    const slot = parseInt(query.slice(0, 8), 16) % slotsPerView;
    return {query, key: this.prefix + userId + ':' + view + ':' + slot};
  }

  // The existing asset change event is emitted in the write transaction and reaches
  // readers only after commit, including when a background worker changes the asset.
  async invalidate(payload: string) {
    const [userId, id, tags] = payload.split(':');
    if (!userId || !id || !uuid.test(userId) || !uuid.test(id)) return;
    const views: readonly View[] = tags === 'tags' ? ['asset-tags'] : assetViews;
    const keys = views.map(view => this.address(userId,view,id).key);
    if (tags === 'tags') for (let slot = 0; slot < slotsPerView; slot++)
      keys.push(this.prefix + userId + ':tag-page:' + slot);
    try { await this.redis.del?.(...keys); }
    catch { this.warn(); }
  }

  async prepare<T>(scope: Scope, view: View, identity: string,
    valid: (value: unknown) => value is T): Promise<CachedAssetRead<T> | undefined> {
    if (scope.chatExecution) return;
    const {query,key} = this.address(scope.userId,view,identity);
    let candidate: { stamp: string; value: T } | undefined;
    try {
      const raw = await this.redis.get(key);
      if (raw && Buffer.byteLength(raw) <= maxEntryBytes) {
        const data = JSON.parse(raw);
        if (data?.query === query && typeof data.stamp === 'string' && valid(data.value)) candidate = data;
      }
    } catch { this.warn(); }

    return async (tx, stamp, load) => {
      if (!stamp) return load();
      if (candidate?.stamp === stamp) return candidate.value;
      const value = await load();
      afterCommit(tx, async () => {
        try {
          const raw = JSON.stringify({query, stamp, value});
          if (Buffer.byteLength(raw) <= maxEntryBytes) await this.redis.set(key, raw, 'EX', lifetime);
        } catch { this.warn(); }
      });
      return value;
    };
  }
}
