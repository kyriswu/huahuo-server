import type pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../config/config.js';
import type { Dependencies } from '../../plugins/dependencies.js';
import { releaseCachePrefix } from '../../lib/cache-namespace.js';
import { assetKinds } from '../../contracts/asset-kind.js';
import { digest } from '../../lib/crypto.js';
import { activeSessionSql, DomainError, transaction, type Scope } from '../identity/store.js';
import { readLiveAssetPage, CONTENT_ASSET_PAGE_SIZE, type AssetPage, type LiveAssetPage } from './content-asset-list.js';

const lifetimeSeconds = 86_400;
const slotsPerAccount = 32;
const maxEntryBytes = 256 * 1024;
type Address = { key: string; query: string };
const uuid = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu;

function isStoredCard(item: AssetPage['items'][number]): boolean {
  if (!item || !uuid.test(item.contentAssetId) || !uuid.test(item.contentAssetRevisionId) || !assetKinds.includes(item.assetKind)) return false;
  return item.state === 'active' && (item.folderId === null || uuid.test(item.folderId))
    && [item.title, item.preview, item.etag, item.contentCursor, item.wordCount, item.sourceKind,
      item.createdAt, item.updatedAt].every(field => typeof field === 'string')
    && (item.sourceRef === null || (typeof item.sourceRef?.kind === 'string' && typeof item.sourceRef.id === 'string'))
    && Array.isArray(item.tags) && item.tags.every(tag => typeof tag?.displayName === 'string');
}

export class AssetPageCache {
  private readonly pending = new Map<string, Promise<LiveAssetPage>>();
  private nextWarning = 0;
  private readonly namespace: string;

  constructor(config: AppConfig, private readonly redis: NonNullable<Dependencies['cache']>,
    private readonly logger?: Pick<FastifyBaseLogger, 'warn'>) {
    this.namespace = releaseCachePrefix(config) + ':asset-pages:v1';
  }

  address(userId: string, cursor?: string, kinds?: string[], bindingId?: string, sources?: string[]): Address {
    if (kinds && sources && kinds.length !== sources.length) throw new DomainError(400, 'BAD_REQUEST');
    // Pairs are positional. Reordering whole pairs is equivalent; swapping sources alone is not.
    const filters = sources && kinds ? sources.map((source, i) => kinds[i] + ':' + source) : (kinds ?? sources ?? []);
    const query = digest(JSON.stringify([userId, 'created_at DESC,id DESC', cursor ?? null, bindingId ?? null,
      kinds && sources ? 'pairs' : sources ? 'sources' : kinds ? 'kinds' : 'all', [...new Set(filters)].sort()]));
    const slot = !cursor && !bindingId && !kinds && !sources ? 0 : 1 + parseInt(query.slice(0, 8), 16) % (slotsPerAccount - 1);
    return {key: `${this.namespace}:${userId}:${slot}`, query};
  }

  async candidate(address: Address): Promise<{version: string; page: AssetPage} | undefined> {
    try {
      const raw = await this.redis.get(address.key);
      if (!raw) return;
      if (Buffer.byteLength(raw) > maxEntryBytes) { this.warn(); return; }
      const entry = JSON.parse(raw);
      if (entry?.query !== address.query) return;
      const page = entry.page;
      if (typeof entry.version === 'string' && Array.isArray(page?.items) && page.items.length <= CONTENT_ASSET_PAGE_SIZE
        && (page.nextCursor === null || typeof page.nextCursor === 'string')
        && page.items.every(isStoredCard)) return entry;
    } catch { /* Redis and decoding errors both fall through to PostgreSQL. */ }
    this.warn();
  }

  private warn() {
    if (!this.logger || Date.now() < this.nextWarning) return;
    this.nextWarning = Date.now() + 60_000;
    this.logger.warn({event: 'asset_list.cache_fallback'}, 'Asset page cache unavailable or invalid');
  }

  // Scope, active recorder binding and durable change markers share one statement.
  // A late cache fill cannot resurrect an obsolete version, even during a rolling deployment.
  private async version(db: Pick<pg.Client, 'query'>, scope: Scope, bindingId?: string) {
    const {rows: [row]} = await db.query<{version: string; device_id: string | null}>(`
      SELECT b.device_id, json_build_array(
        coalesce((SELECT next_cursor FROM account_content_state WHERE user_id=$2),0), b.device_id
      )::text AS version
      FROM (${activeSessionSql}) session LEFT JOIN recorder_bindings b
        ON b.user_id=$2 AND b.binding_id=$3 AND b.unbound_at IS NULL`,
    [scope.sessionId, scope.userId, bindingId ?? null]);
    if (!row) throw new DomainError(401, 'AUTH_SESSION_EXPIRED');
    if (bindingId && !row.device_id) throw new DomainError(404, 'RECORDER_BINDING_NOT_FOUND');
    return row.version;
  }

  async read(pool: pg.Pool, scope: Scope, address: Address, bindingId: string | undefined,
    load: (tx: pg.PoolClient) => Promise<AssetPage>) {
    const entry = await this.candidate(address);
    let version: string;
    if (entry) {
      const checked = await transaction(pool, async tx => {
        const version = await this.version(tx, scope, bindingId);
        const page = version === entry.version ? await readLiveAssetPage(tx, scope.userId, entry.page) : undefined;
        return {version, page};
      });
      if (checked.page) return checked.page;
      version = checked.version;
    } else {
      version = await this.version(pool, scope, bindingId);
    }
    // Each caller authorizes before joining. Waiters hold no PostgreSQL connection.
    return this.fill(address, version, () => transaction(pool, async tx => {
      const base = await load(tx);
      return {base, live: await readLiveAssetPage(tx, scope.userId, base)};
    }));
  }

  async fill(address: Address, version: string, load: () => Promise<{base: AssetPage; live: LiveAssetPage}>) {
    const id = address.query + ':' + version;
    const pending = this.pending.get(id);
    if (pending) return pending;
    const result = load().then(async ({base, live}) => {
      const value = JSON.stringify({query: address.query, version, page:base});
      if (Buffer.byteLength(value) <= maxEntryBytes) {
        try { await this.redis.set(address.key, value, 'EX', lifetimeSeconds); }
        catch { this.warn(); }
      }
      return live;
    });
    this.pending.set(id, result);
    try { return await result; }
    finally { this.pending.delete(id); }
  }
}
