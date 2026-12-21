import { Value } from '@sinclair/typebox/value';
import type pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../config/config.js';
import type { Dependencies } from '../../plugins/dependencies.js';
import { activeSessionSql, afterCommit, assertScope, DomainError, transaction, type Scope } from '../identity/store.js';
import { CatalogSchema, type Catalog, type PublicSceneKey, type SceneKey } from './model.js';
import type { TemplateConstant } from './prompt-variables.js';

type Directory = { catalog: Catalog; revision: number };
type Candidate = { scene: PublicSceneKey; revision: number; catalog: Catalog };
type Row = { catalog: Catalog | null; revision: number | null };

// A matching published revision is immutable. Constants have a separate edit lifecycle.
const projection = (revision: string) =>
  `p.revision, CASE WHEN p.revision IS DISTINCT FROM ${revision}::integer THEN p.catalog END AS catalog`;

export class PublishedTemplates {
  private nextWarning = 0;
  constructor(private readonly redis?: Dependencies['cache'], private readonly namespace = '',
    private readonly logger?: Pick<FastifyBaseLogger, 'warn'>) {}

  static forService(config: AppConfig, redis?: Dependencies['cache'], logger?: FastifyBaseLogger) {
    const release = process.env.HUAHUO_IMAGE_REVISION || config.telemetry.version;
    return new PublishedTemplates(redis, `${config.queuePrefix}:${release}`, logger);
  }

  private key(scene: PublicSceneKey) { return `${this.namespace}:published-template:v1:${scene}`; }

  private warn(scene: PublicSceneKey, operation: 'read' | 'write') {
    if (!this.logger || Date.now() < this.nextWarning) return;
    this.nextWarning = Date.now() + 60_000;
    this.logger.warn({event: 'ai_template.cache_fallback', scene, operation}, 'Published template cache unavailable or invalid');
  }

  // Read Redis before checking out a PostgreSQL connection.
  async candidate(scene: PublicSceneKey): Promise<Candidate | undefined> {
    if (!this.redis) return;
    try {
      const raw = await this.redis.get(this.key(scene));
      if (!raw) return;
      const value = JSON.parse(raw);
      if (value?.scene === scene && Number.isInteger(value.revision) && value.revision > 0 && value.revision <= 2147483647
          && Value.Check(CatalogSchema, value.catalog)) return value;
    } catch { /* Treat Redis and JSON errors as misses. */ }
    this.warn(scene, 'read');
  }

  private async remember(candidate: Candidate) {
    try { await this.redis?.set(this.key(candidate.scene), JSON.stringify(candidate), 'EX', 300); }
    catch { this.warn(candidate.scene, 'write'); }
  }

  private async directory(scene: SceneKey, row: Row | undefined, candidate?: Candidate, tx?: pg.PoolClient): Promise<Directory> {
    if (!row?.revision) throw new DomainError(503, 'AI_TEMPLATE_CATALOG_UNAVAILABLE');
    if (candidate?.scene === scene && candidate.revision === row.revision) {
      return { revision: row.revision, catalog: candidate.catalog };
    }
    if (!row.catalog) throw new DomainError(503, 'AI_TEMPLATE_CATALOG_UNAVAILABLE');
    const result = { revision: row.revision, catalog: row.catalog };
    if (this.redis && (scene === 'content_asset_outline' || scene === 'editor_polish')) {
      const fill = () => this.remember({scene, ...result});
      if (tx) afterCommit(tx, fill);
      else await fill();
    }
    return result;
  }

  async read(tx: pg.PoolClient, scene: SceneKey, candidate?: Candidate) {
    const revision = candidate?.scene === scene ? candidate.revision : null;
    const {rows: [row]} = await tx.query<Row & {constants: TemplateConstant[]}>(
      `SELECT ${projection('$2')},s.constants FROM ai_template_published p
       JOIN ai_template_scenes s ON s.scene_key=p.scene_key WHERE p.scene_key=$1`, [scene, revision]);
    const directory = await this.directory(scene, row, candidate, tx);
    return { ...directory, constants: row!.constants };
  }

  async directoryForSession(pool: pg.Pool, scope: Scope, scene: PublicSceneKey): Promise<Directory> {
    const candidate = await this.candidate(scene);
    if (scope.chatExecution) return transaction(pool, async tx => {
      await assertScope(tx, scope);
      return this.read(tx, scene, candidate);
    });
    // One checkout verifies both the caller and the current publication, including on a cache hit.
    const {rows: [row]} = await pool.query<Row>(`SELECT ${projection('$4')} FROM (${activeSessionSql}) session
      LEFT JOIN ai_template_published p ON p.scene_key=$3`,
    [scope.sessionId, scope.userId, scene, candidate?.revision ?? null]);
    if (!row) throw new DomainError(401, 'AUTH_SESSION_EXPIRED');
    return this.directory(scene, row, candidate);
  }
}
