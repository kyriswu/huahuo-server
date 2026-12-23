import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../config/config.js';
import { JevError } from '../../lib/jev/index.js';
import { EmbeddingError } from '../../integrations/embedding.js';
import { SearchIndexError } from '../../lib/search-index/types.js';
import { withTraceId } from '../../lib/trace.js';
import { WorkGate } from '../../lib/work-gate.js';
import { MAX_ASSET_GRAPH_CONCURRENCY } from '../tasks/task-policy.js';
import { observeTaskMetrics, type GraphJobOutcome, type TaskMetrics } from '../../plugins/metrics.js';
import { DomainError, transaction, type Scope, type TransactionBudget } from '../identity/store.js';
import { graphEligibleAssetSql, type GraphSource } from '../content-assets/graph-source.js';
import { GraphVectorError, graphVectorIndex, type GraphVectorIndex, type IndexSource } from './vector-index.js';
import { graphKeywordTerms } from './keyword.js';
import { eligibleSource, findGraphCandidates, mergeGraphCandidates, type GraphMatch } from './candidates.js';
import { createGraphReviewer, type GraphReviewer } from './jev-selector.js';
import {
  evidenceSnippets, extractSemantics, GraphAgentRequestError, GraphInvalidExtractionError, GraphInvalidSelectionError,
  graphGenerator, graphSourceMaxChars, type SemanticItem, type DisplayPriority, type GraphSelection,
} from './matcher.js';

type Receipt = {
  event_id: string;
  user_id: string;
  object_id: string;
  graph_source: GraphSource;
  graph_attempts: number;
};
type Claim = Receipt & {lease: string; stage?: string};
type Source = {title: string; text: string; recommendations_ready: boolean; semantics: SemanticItem[] | null; index_generation: string | null; indexed: boolean};
type Outcome = Exclude<GraphJobOutcome, 'lease_lost' | 'contended'>;
type InvalidAttempt = 'invalidExtractionAttempts' | 'invalidSelectionAttempts';
type Retry = {invalid?: InvalidAttempt; retryAfterMs?: number};
type Database = Pick<pg.PoolClient, 'query'>;
type Recommendation = GraphMatch & {displayPriority: DisplayPriority};
const eligibleAsset = graphEligibleAssetSql('a');
const ready = "e.graph_due_at<=now() AND e.graph_source IS NOT NULL AND NOT EXISTS(" +
  "SELECT 1 FROM asset_graph_accounts g WHERE g.user_id=e.user_id AND g.lease_until>now())";
const leaseLost = (error: unknown) => error instanceof DomainError && error.code === 'GRAPH_LEASE_LOST';

// The event was authorized when accepted; a normal logout does not cancel it.
async function accountActive(db: Database, userId: string) {
  const result = await db.query(
    "SELECT 1 FROM users WHERE id=$1 AND status='active' AND deleted_at IS NULL", [userId],
  );
  return result.rowCount === 1;
}

export class GraphProcessor {
  private readonly database: WorkGate;
  private readonly select: GraphReviewer;

  constructor(private pool: pg.Pool, private config: AppConfig,
    private generate = graphGenerator(config), select?: GraphReviewer,
    private logger?: FastifyBaseLogger, private metrics?: TaskMetrics,
    private index: GraphVectorIndex = graphVectorIndex(config)) {
    // Model concurrency can be high. Queue short DB operations outside the
    // driver and release every connection before calling a model.
    const slots = Math.min(pool.options?.max ?? config.poolMax, 4);
    // The Worker may raise its admitted graph concurrency while running.
    // The database operation slots remain bounded by the existing pool.
    this.database = new WorkGate(slots, MAX_ASSET_GRAPH_CONCURRENCY + 4);
    this.select = select ?? createGraphReviewer(config.assetGraphReviewProvider, generate);
  }

  async backlog() {
    const {rows: [backlog]} = await this.database.run(() => this.pool.query<{pendingCount:number;oldestWaitingSeconds:number}>([
      'SELECT count(*)::int AS "pendingCount",',
      'coalesce(greatest(0,extract(epoch FROM now()-min(graph_due_at))),0)::float8 AS "oldestWaitingSeconds"',
      'FROM (SELECT e.graph_due_at FROM content_events e WHERE ' + ready,
      'ORDER BY e.graph_due_at,e.occurred_at,e.event_id LIMIT 50001) due',
    ].join('\n')));
    return backlog!;
  }

  async availableAccounts(limit: number) {
    if (limit <= 0) return 0;
    // Only sample the due-index prefix. A very large account cannot occupy
    // hundreds of model slots, and the next dispatch sees newly free accounts.
    const {rows: [sample]} = await this.database.run(() => this.pool.query<{count: number}>([
      'SELECT count(DISTINCT user_id)::int AS count FROM (',
      'SELECT e.user_id FROM content_events e WHERE ' + ready,
      'ORDER BY e.graph_due_at,e.occurred_at,e.event_id LIMIT $1) due',
    ].join('\n'), [Math.max(64, limit * 8)]));
    return Math.min(limit, sample!.count);
  }

  private async claim(canClaim: () => boolean, signal: AbortSignal): Promise<Claim | 'contended' | undefined> {
    if (!this.config.assetGraphEnabled || this.config.assetGraphCompute === false || !canClaim()) return;
    return this.database.run(() => transaction(this.pool, async tx => {
      if (!canClaim()) return;
      const {rows: [receipt]} = await tx.query<Receipt>(
        "SELECT e.event_id,e.user_id,e.object_id,e.graph_source,e.graph_attempts FROM content_events e WHERE " + ready +
        " ORDER BY e.graph_due_at,e.occurred_at,e.event_id LIMIT 1 FOR UPDATE OF e SKIP LOCKED",
      );
      if (!receipt || !canClaim()) return;
      const lease = randomUUID();
      const {rows: [owner]} = await tx.query<{lease_until: Date}>([
        "INSERT INTO asset_graph_accounts(user_id,lease,lease_until) VALUES($1,$2,clock_timestamp()+interval '2 minutes')",
        "ON CONFLICT(user_id) DO UPDATE SET lease=excluded.lease,lease_until=clock_timestamp()+interval '2 minutes'",
        "WHERE asset_graph_accounts.lease_until IS NULL OR asset_graph_accounts.lease_until<=clock_timestamp()",
        "RETURNING lease_until",
      ].join(' '), [receipt.user_id, lease]);
      if (!owner) return 'contended' as const;
      if (!canClaim()) {
        await tx.query('UPDATE asset_graph_accounts SET lease=NULL,lease_until=NULL WHERE user_id=$1 AND lease=$2',
          [receipt.user_id, lease]);
        return;
      }
      await tx.query("UPDATE content_events SET graph_due_at=$2,graph_outcome=NULL WHERE event_id=$1",
        [receipt.event_id, owner.lease_until]);
      return {...receipt, lease};
    }), signal);
  }

  private scope(r: Receipt): Scope {
    return {userId: r.user_id, sessionId: r.graph_source.session, authMethod: r.graph_source.method, traceId: r.event_id};
  }

  private async source(db: Database, r: Receipt, readText: boolean, lock = false) {
    const s = r.graph_source;
    const outline = s.part === 'outline';
    const content = outline ? 'run.result_text' : 'p.content_markdown';
    const text = readText
      ? `CASE WHEN stored.semantics IS NULL THEN left(${content},${graphSourceMaxChars}) ELSE '' END` : "''";
    const join = outline
      ? `JOIN ai_template_runs run ON run.id=a.selected_outline_run_id AND run.id=$3
          AND run.user_id=a.user_id AND run.content_asset_id=a.content_asset_id
          AND run.scene_key='content_asset_outline' AND run.state='succeeded'`
      : `JOIN content_asset_parts p ON p.content_asset_id=a.content_asset_id
          AND p.part='raw' AND p.part_revision_id=$3`;
    const kind = outline ? "a.asset_kind<>'image'" : "a.asset_kind='image'";
    const {rows: [row]} = await db.query<Source>([
      `SELECT a.title,${text} AS text,stored.semantics,stored.index_generation,stored.indexed,`,
      "coalesce(stored.recommendations_ready,false) AS recommendations_ready",
      `FROM content_assets a ${join} LEFT JOIN asset_graph_sources stored`,
      "ON stored.user_id=a.user_id AND stored.asset_id=a.content_asset_id AND stored.source_version=$3 AND stored.part=$4 AND stored.retire_at IS NULL",
      "WHERE a.user_id=$1 AND a.content_asset_id=$2 AND " + eligibleAsset + " AND " + kind,
      lock ? (outline ? "FOR SHARE OF a" : "FOR SHARE OF a,p") : "",
    ].join('\n'), [r.user_id, r.object_id, s.version, s.part]);
    return row && {...row, text: row.text.slice(0, graphSourceMaxChars).replace(/[\uD800-\uDBFF]$/u, '')};
  }

  // Preserve the lock order and check database time after acquiring both locks.
  private async lockClaim(tx: pg.PoolClient, r: Claim) {
    const receipt = await tx.query(
      'SELECT event_id FROM content_events WHERE event_id=$1 AND user_id=$2 AND graph_due_at IS NOT NULL FOR UPDATE',
      [r.event_id, r.user_id],
    );
    if (!receipt.rowCount) return false;
    const owner = await tx.query(
      `WITH locked AS MATERIALIZED (
        SELECT lease,lease_until FROM asset_graph_accounts WHERE user_id=$1 FOR UPDATE
      ) SELECT 1 FROM locked WHERE lease=$2 AND lease_until>clock_timestamp()`, [r.user_id, r.lease],
    );
    return owner.rowCount === 1;
  }

  private async guard(tx: pg.PoolClient, r: Claim) {
    if (!await this.lockClaim(tx, r)) return 'lease_lost';
    if (!await accountActive(tx, r.user_id)) return 'authorization_lost';
    return await this.source(tx, r, false, true) ? 'current' : 'superseded';
  }

  private async finishClaim(tx: pg.PoolClient, r: Claim, outcome: Outcome, retry: Retry = {}): Promise<Outcome> {
    const invalid = retry.invalid;
    const base = outcome === 'retry' ? (invalid ? 10_000 : [10_000, 30_000][r.graph_attempts] ?? 120_000) : null;
    const hint = retry.retryAfterMs;
    const validHint = hint !== undefined && hint >= 0 && Number.isSafeInteger(hint + Date.now()) ? hint : 0;
    const delay = base === null ? null : Math.max(validHint, base + Math.floor(Math.random() * Math.ceil(base / 5 + 1)));
    const terminal = outcome === 'retry' ? null : outcome;
    const attempts = outcome === 'retry' && !invalid ? Math.min(r.graph_attempts + 1, 3) : r.graph_attempts;
    const invalidCount = invalid ? (r.graph_source[invalid] ?? 0) + 1 : null;
    // If the lease expired while writing graph state, roll back that state too.
    const live = await tx.query(
      `UPDATE asset_graph_accounts SET lease=NULL,lease_until=NULL
        WHERE user_id=$1 AND lease=$2 AND lease_until>clock_timestamp()`, [r.user_id, r.lease],
    );
    if (live.rowCount !== 1) throw new DomainError(409, 'GRAPH_LEASE_LOST');
    await tx.query([
      "UPDATE content_events SET graph_due_at=clock_timestamp()+$2::bigint*interval '1 millisecond',graph_outcome=$3,",
      "graph_attempts=$4,graph_source=CASE WHEN $5::text IS NULL THEN graph_source",
      "ELSE jsonb_set(graph_source,ARRAY[$5]::text[],to_jsonb($6::integer),true) END",
      "WHERE event_id=$1",
    ].join(' '), [r.event_id, delay, terminal, attempts, invalid ?? null, invalidCount]);
    return outcome;
  }

  private async finish(r: Claim, outcome: Outcome, retry?: Retry): Promise<GraphJobOutcome> {
    try {
      return await this.database.run(() => transaction(this.pool, async tx => {
        const guard = await this.guard(tx, r);
        if (guard === 'lease_lost') return guard;
        return guard === 'current' ? this.finishClaim(tx, r, outcome, retry) : this.finishClaim(tx, r, guard);
      }));
    } catch (error) {
      if (leaseLost(error)) return 'lease_lost';
      throw error;
    }
  }

  private async prepare(r: Claim, items: SemanticItem[], signal: AbortSignal) {
    return this.database.run(() => transaction(this.pool, async tx => {
      const guard = await this.guard(tx, r);
      if (guard === 'lease_lost') return {outcome: guard} as const;
      if (guard !== 'current') return {outcome: await this.finishClaim(tx, r, guard)} as const;
      // Retain obsolete generations beyond the maximum lifetime of any in-flight write.
      await tx.query(`UPDATE asset_graph_sources SET retire_at=now()+interval '3 minutes'
        WHERE user_id=$1 AND asset_id=$2 AND retire_at IS NULL`, [r.user_id,r.object_id]);
      const {rows: [stored]} = await tx.query<{index_generation: string}>(`INSERT INTO asset_graph_sources
        (user_id,asset_id,source_version,part,semantics,recommendations_ready) VALUES($1,$2,$3,$4,$5,$6)
        RETURNING index_generation`, [r.user_id,r.object_id,r.graph_source.version,r.graph_source.part,
          JSON.stringify(items),items.length === 0]);
      if (!items.length) {
        await this.replaceRecommendations(tx, r, []);
        return {outcome: await this.finishClaim(tx, r, 'empty')} as const;
      }
      const live = await tx.query(`UPDATE content_events SET graph_attempts=0 WHERE event_id=$1 AND EXISTS(
        SELECT 1 FROM asset_graph_accounts WHERE user_id=$2 AND lease=$3 AND lease_until>clock_timestamp())`,
        [r.event_id,r.user_id,r.lease]);
      if (!live.rowCount) throw new DomainError(409, 'GRAPH_LEASE_LOST');
      return {generation: stored!.index_generation};
    }), signal);
  }

  async cleanup(signal: AbortSignal) {
    const {rows} = await this.database.run(() => this.pool.query<{index_generation: string}>(
      'SELECT index_generation FROM asset_graph_sources WHERE retire_at<=now() ORDER BY retire_at,index_generation LIMIT 32'), signal);
    if (!rows.length) return;
    const ids = rows.map(row => row.index_generation);
    await this.index.remove(ids, signal);
    await this.database.run(() => this.pool.query(
      'DELETE FROM asset_graph_sources WHERE index_generation=ANY($1::bigint[]) AND retire_at<=now()', [ids]), signal);
  }

  private async replaceRecommendations(tx: pg.PoolClient, r: Claim, chosen: Recommendation[]): Promise<GraphSelection[]> {
    if (!chosen.length) {
      await tx.query('DELETE FROM asset_graph_recommendations WHERE user_id=$1 AND src=$2', [r.user_id, r.object_id]);
      return [];
    }
    const {rows} = await tx.query<GraphSelection>([
      'WITH eligible_targets AS MATERIALIZED (SELECT t.id,t.priority,t.ord FROM unnest($3::uuid[],$4::bigint[],$5::smallint[]) WITH ORDINALITY t(id,gen,priority,ord)',
      ' JOIN asset_graph_sources s ON s.user_id=$1 AND s.asset_id=t.id AND s.index_generation=t.gen',
      ' JOIN content_assets a ON a.user_id=$1 AND a.content_asset_id=t.id WHERE ' + eligibleSource + ' FOR SHARE OF a,s),',
      'removed AS (DELETE FROM asset_graph_recommendations rec WHERE rec.user_id=$1 AND rec.src=$2',
      ' AND NOT EXISTS(SELECT 1 FROM eligible_targets t WHERE t.id=rec.dst)),',
      'inserted AS (INSERT INTO asset_graph_recommendations(user_id,src,dst,display_priority)',
      ' SELECT $1,$2,id,priority FROM eligible_targets ORDER BY ord ON CONFLICT(user_id,src,dst) DO UPDATE',
      ' SET display_priority=EXCLUDED.display_priority WHERE asset_graph_recommendations.display_priority<>EXCLUDED.display_priority)',
      'SELECT id AS "assetId",priority AS "displayPriority" FROM eligible_targets ORDER BY ord',
    ].join('\n'), [r.user_id, r.object_id, chosen.map(row => row.asset_id), chosen.map(row => row.generation), chosen.map(row => row.displayPriority)]);
    return rows;
  }

  private async publish(r: Claim, generation: string, chosen: Recommendation[]): Promise<{outcome: GraphJobOutcome; published: GraphSelection[]}> {
    return this.database.run(() => transaction(this.pool, async tx => {
      const guard = await this.guard(tx, r);
      if (guard === 'lease_lost') return {outcome: guard, published: []};
      if (guard !== 'current') return {outcome: await this.finishClaim(tx, r, guard), published: []};
      const current = await tx.query(`UPDATE asset_graph_sources SET recommendations_ready=true
        WHERE user_id=$1 AND asset_id=$2 AND index_generation=$3 AND retire_at IS NULL AND indexed`,
        [r.user_id, r.object_id, generation]);
      if (!current.rowCount) return {outcome: await this.finishClaim(tx, r, 'retry'), published: []};
      const published = await this.replaceRecommendations(tx, r, chosen);
      return {outcome: await this.finishClaim(tx, r, published.length ? 'completed' : 'empty'), published};
    }));
  }

  // Jev executes this immediately before sending. The transaction ends before
  // network I/O and uses the graph receipt's ownership, not a user login session.
  private async authorize(r: Claim, signal: AbortSignal, budget?: TransactionBudget) {
    await this.database.run(() => transaction(this.pool, async tx => {
      const guard = await this.guard(tx, r);
      if (guard === 'lease_lost') throw new DomainError(409, 'GRAPH_LEASE_LOST');
      if (guard === 'authorization_lost') throw new DomainError(401, 'AUTH_ACCOUNT_INACTIVE');
      if (guard === 'superseded') throw new DomainError(409, 'GRAPH_SOURCE_SUPERSEDED');
      const live = await tx.query('SELECT 1 FROM asset_graph_accounts WHERE user_id=$1 AND lease=$2 AND lease_until>clock_timestamp()',
        [r.user_id, r.lease]);
      if (!live.rowCount) throw new DomainError(409, 'GRAPH_LEASE_LOST');
      signal.throwIfAborted();
    }, budget), budget?.signal ?? signal);
  }

  private async process(r: Claim, signal: AbortSignal): Promise<GraphJobOutcome> {
    r.stage = 'semantic_source';
    const scope = this.scope(r);
    const source = await this.database.run(async () => {
      if (!await accountActive(this.pool, r.user_id)) throw new DomainError(401, 'AUTH_ACCOUNT_INACTIVE');
      return this.source(this.pool, r, true);
    }, signal);
    // Recheck under lock in finish before discarding an ineligible source.
    if (!source) return this.finish(r, 'retry');
    if (source.recommendations_ready) {
      const existing = await this.database.run(() => this.pool.query(
        'SELECT 1 FROM asset_graph_recommendations WHERE user_id=$1 AND src=$2 LIMIT 1', [r.user_id, r.object_id]), signal);
      return this.finish(r, existing.rowCount ? 'completed' : 'empty');
    }

    let items = source.semantics;
    let generation = source.index_generation;
    if (!items) {
      r.stage = 'semantic_extraction';
      await this.authorize(r, signal);
      items = await extractSemantics(source.text, this.generate, scope, signal, (r.graph_source.invalidExtractionAttempts ?? 0) > 0);
      const result = await this.prepare(r, items, signal);
      if (result.outcome !== undefined) return result.outcome;
      generation = result.generation;
      r.graph_attempts = 0;
    }
    r.stage = 'semantic_index';
    if (!generation) throw new Error('GRAPH_GENERATION_MISSING');
    const key: IndexSource = {userId: r.user_id, assetId: r.object_id, version: r.graph_source.version, generation};
    const terms = graphKeywordTerms(items);
    await this.authorize(r, signal);
    // A lost write acknowledgement can leave complete vectors under this exact generation.
    const cached = source.semantics ? await this.index.read(key, items.length, signal) : {vectors: [], keywordsIndexed: false};
    let vectors = cached.vectors;
    if (!vectors.length) {
      vectors = await this.index.embed(items, signal, totalTokens => {
        this.logger?.info({event: 'asset_graph.embedding_usage', traceId:r.event_id, assetId:r.object_id, totalTokens}, 'Asset graph embedding usage');
      });
    }
    if (!cached.keywordsIndexed) {
      await this.authorize(r, signal);
      await this.index.write(key, vectors, items, signal);
    }
    if (!source.indexed) {
      await this.database.run(() => transaction(this.pool, async tx => {
        const guard = await this.guard(tx, r);
        if (guard === 'lease_lost') throw new DomainError(409, 'GRAPH_LEASE_LOST');
        if (guard !== 'current') throw new DomainError(409, 'GRAPH_SOURCE_SUPERSEDED');
        const current = await tx.query('UPDATE asset_graph_sources SET indexed=true WHERE index_generation=$1 AND retire_at IS NULL', [generation]);
        if (!current.rowCount) throw new DomainError(409, 'GRAPH_SOURCE_SUPERSEDED');
      }), signal);
    }
    r.stage = 'semantic_recall';
    const hits: Awaited<ReturnType<GraphVectorIndex['nearest']>>[] = [];
    for (const vector of vectors) hits.push(await this.index.nearest(key, vector, signal));
    const keywordHits = await this.index.keywords(key, terms, signal);
    const semantics = items;
    const candidates = await this.database.run(() => findGraphCandidates(this.pool,r.user_id,r.object_id,semantics,hits,
      {title: source.title, terms},keywordHits), signal);
    const review = mergeGraphCandidates(candidates);
    const chosen: Recommendation[] = [];
    if (review.length) {
      r.stage = 'semantic_review';
      const selections = await this.select(review, {scope, signal, authorize: budget => this.authorize(r, signal, budget),
        onUsage: usage => this.logger?.info({event: 'asset_graph.jev_usage', traceId: r.event_id, assetId: r.object_id, ...usage},
          'Asset graph Jev usage')});
      const byId = new Map(review.map(candidate => [candidate.asset_id, candidate]));
      for (const {assetId, displayPriority} of selections) {
        const match = byId.get(assetId);
        if (!match) continue;
        const priority = displayPriority & match.reviewMask;
        if (!priority) continue;
        chosen.push({...match, displayPriority: priority as DisplayPriority});
        byId.delete(assetId);
      }
    }
    r.stage = 'semantic_publish';
    const {outcome, published} = await this.publish(r, generation, chosen);
    this.logger?.info({event:'asset_graph.candidates',traceId:r.event_id,assetId:r.object_id,
      directions:items.length,excerpts:items.flatMap(evidenceSnippets).length,candidates:candidates.deep.map(candidate => candidate.asset_id),
      directCandidateAssetIds:candidates.direct.map(candidate => candidate.asset_id),
      directCandidateSimilarities:candidates.direct.map(candidate => candidate.similarity),
      selectedAssetIds:chosen.map(candidate=>candidate.asset_id),
      selectedPriorities:chosen.map(candidate=>candidate.displayPriority),
      publishedAssetIds:published.map(candidate=>candidate.assetId),
      publishedPriorities:published.map(candidate=>candidate.displayPriority),outcome}, 'Asset graph candidates reviewed');
    return outcome;
  }

  async run(signal: AbortSignal, canClaim: () => boolean = () => true): Promise<boolean> {
    if (signal.aborted) return false;
    const started = performance.now();
    const r = await this.claim(() => !signal.aborted && canClaim(), signal);
    if (!r) return false;
    if (r === 'contended') {
      this.record('contended', started);
      return true;
    }
    let outcome: GraphJobOutcome;
    try { outcome = await withTraceId(r.event_id, () => this.process(r, signal)); }
    catch (error) {
      if (leaseLost(error)) {
        outcome = 'lease_lost';
      } else if (error instanceof JevError) {
        // #348 permits replay only after explicit upstream rejection due to capacity.
        outcome = await this.finish(r, error.retryable ? 'retry' : 'failed', {retryAfterMs: error.retryAfterMs});
        this.logger?.warn({event: 'asset_graph.jev_review_failed', traceId: r.event_id,
          assetId: r.object_id, stage: r.stage, err: error, reason: error.code, retryAfterMs: error.retryAfterMs, outcome}, 'Asset graph Jev review interrupted');
      } else if (error instanceof GraphInvalidExtractionError || error instanceof GraphInvalidSelectionError) {
        const extract = error instanceof GraphInvalidExtractionError;
        const invalid = extract ? 'invalidExtractionAttempts' : 'invalidSelectionAttempts';
        const attempt = (r.graph_source[invalid] ?? 0) + 1;
        outcome = await this.finish(r, attempt >= 2 ? 'failed' : 'retry', {invalid});
        this.logger?.warn({event: extract ? 'asset_graph.extraction_invalid' : 'asset_graph.selection_invalid',
          traceId: r.event_id, assetId: r.object_id, stage: r.stage, err: error, reason: error.reason, attempt, outcome}, 'Invalid asset graph model output');
      } else {
        const authorizationLost = error instanceof DomainError && error.statusCode === 401;
        const permanent = error instanceof GraphAgentRequestError && !error.retryable;
        outcome = await this.finish(r, authorizationLost ? 'authorization_lost' : permanent ? 'failed' : 'retry');
        this.logger?.warn({event: 'asset_graph.job_error', traceId: r.event_id, assetId: r.object_id, stage: r.stage, err: error, outcome,
          reason: signal.aborted ? 'interrupted' : error instanceof GraphAgentRequestError || error instanceof GraphVectorError
            ? error.message : error instanceof SearchIndexError || error instanceof EmbeddingError ? error.code : 'processing_error'},
        'Asset graph processing interrupted');
      }
    }
    this.logger?.info({event: 'asset_graph.job_outcome', traceId: r.event_id, assetId: r.object_id, outcome},
      'Asset graph job finished');
    this.record(outcome, started);
    return true;
  }

  private record(outcome: GraphJobOutcome, started: number) {
    observeTaskMetrics(this.metrics, m => m.recordGraphJob?.(outcome, (performance.now() - started) / 1000));
  }
}
