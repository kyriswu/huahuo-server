import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../config/config.js';
import { JevError } from '../../lib/jev/index.js';
import { WorkGate } from '../../lib/work-gate.js';
import { observeTaskMetrics, type GraphJobOutcome, type TaskMetrics } from '../../plugins/metrics.js';
import { DomainError, transaction, type Scope, type TransactionBudget } from '../identity/store.js';
import { graphEligibleAssetSql, type GraphSource } from '../content-assets/graph-source.js';
import { evidenceFragments } from './fragments.js';
import { findGraphCandidates, type GraphMatch } from './candidates.js';
import { createGraphReviewer, type GraphReviewer } from './jev-selector.js';
import {
  extractMentions, GraphAgentRequestError, GraphInvalidExtractionError, GraphInvalidSelectionError,
  graphGenerator, graphSourceMaxChars, type GraphExtraction, type GraphMention,
} from './matcher.js';

type Receipt = {
  event_id: string;
  user_id: string;
  object_id: string;
  graph_source: GraphSource;
  graph_attempts: number;
};
type Claim = Receipt & {lease: string};
type Source = {text: string; prepared: boolean; recommendations_ready: boolean; evidence: string | null};
type Outcome = Exclude<GraphJobOutcome, 'lease_lost' | 'contended'>;
type InvalidAttempt = 'invalidExtractionAttempts' | 'invalidSelectionAttempts';
type Retry = {invalid?: InvalidAttempt; retryAfterMs?: number};
type Database = Pick<pg.PoolClient, 'query'>;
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
    private logger?: FastifyBaseLogger, private metrics?: TaskMetrics) {
    // Model concurrency can be high. Queue short DB operations outside the
    // driver and release every connection before calling a model.
    const slots = Math.min(pool.options?.max ?? config.poolMax, 4);
    this.database = new WorkGate(slots, Math.max(16, config.assetGraphConcurrency + 4));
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
      ? `CASE WHEN stored.source_version IS NULL THEN left(${content},${graphSourceMaxChars}) ELSE '' END` : "''";
    const join = outline
      ? `JOIN ai_template_runs run ON run.id=a.selected_outline_run_id AND run.id=$3
          AND run.user_id=a.user_id AND run.content_asset_id=a.content_asset_id
          AND run.scene_key='content_asset_outline' AND run.state='succeeded'`
      : `JOIN content_asset_parts p ON p.content_asset_id=a.content_asset_id
          AND p.part='raw' AND p.part_revision_id=$3`;
    const kind = outline ? "a.asset_kind<>'image'" : "a.asset_kind='image'";
    const {rows: [row]} = await db.query<Source>([
      `SELECT ${text} AS text,stored.source_version IS NOT NULL AS prepared,`,
      "coalesce(stored.recommendations_ready,false) AS recommendations_ready,stored.evidence",
      `FROM content_assets a ${join} LEFT JOIN asset_graph_sources stored`,
      "ON stored.user_id=a.user_id AND stored.asset_id=a.content_asset_id AND stored.source_version=$3 AND stored.part=$4",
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

  private async prepare(r: Claim, extraction: GraphExtraction, signal: AbortSignal): Promise<GraphJobOutcome | 'prepared'> {
    const result = await this.database.run(() => transaction(this.pool, async tx => {
      const guard = await this.guard(tx, r);
      if (guard === 'lease_lost') return guard;
      if (guard !== 'current') return this.finishClaim(tx, r, guard);
      const s = r.graph_source;
      const {mentions,evidence} = extraction;
      await tx.query([
        'INSERT INTO asset_graph_sources(user_id,asset_id,source_version,part,recommendations_ready,evidence)',
        'VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(user_id,asset_id) DO UPDATE SET',
        'source_version=excluded.source_version,part=excluded.part,recommendations_ready=excluded.recommendations_ready,evidence=excluded.evidence',
      ].join(' '), [r.user_id, r.object_id, s.version, s.part, mentions.length === 0, evidence]);
      await tx.query('DELETE FROM asset_graph_fragments WHERE user_id=$1 AND asset_id=$2', [r.user_id, r.object_id]);
      if (evidence) await tx.query(
        'INSERT INTO asset_graph_fragments(user_id,asset_id,fragment) SELECT $1,$2,fragment FROM unnest($3::text[]) fragment',
        [r.user_id,r.object_id,evidenceFragments(evidence)]);
      await tx.query('DELETE FROM asset_graph_mentions WHERE user_id=$1 AND asset_id=$2', [r.user_id, r.object_id]);
      if (!mentions.length) {
        await this.replaceRecommendations(tx, r, []);
        return this.finishClaim(tx, r, 'empty');
      }
      await tx.query([
        'INSERT INTO asset_graph_mentions(user_id,asset_id,kind,match_key,group_key,excerpt)',
        'SELECT $1,$2,m.kind,m.match_key,m.group_key,m.excerpt',
        'FROM jsonb_to_recordset($3::jsonb) AS m(kind text,match_key text,group_key text,excerpt text)',
      ].join(' '), [r.user_id, r.object_id, JSON.stringify(mentions)]);
      // Preserve the durable checkpoint, reset transient backoff and continue
      // on the same live lease. A failed fence rolls back the checkpoint.
      const checkpoint = await tx.query([
        'UPDATE content_events SET graph_attempts=0 WHERE event_id=$1 AND EXISTS(',
        'SELECT 1 FROM asset_graph_accounts WHERE user_id=$2 AND lease=$3 AND lease_until>clock_timestamp())',
      ].join('\n'), [r.event_id, r.user_id, r.lease]);
      if (checkpoint.rowCount !== 1) throw new DomainError(409, 'GRAPH_LEASE_LOST');
      return 'prepared' as const;
    }), signal);
    if (result === 'prepared') r.graph_attempts = 0;
    return result;
  }

  private async replaceRecommendations(tx: pg.PoolClient, r: Claim, chosen: GraphMatch[]) {
    if (!chosen.length) {
      await tx.query('DELETE FROM asset_graph_recommendations WHERE user_id=$1 AND src=$2', [r.user_id, r.object_id]);
      return 0;
    }
    const {rows: [result]} = await tx.query<{count: number}>([
      'WITH eligible_targets AS MATERIALIZED (SELECT t.id,t.ord FROM unnest($3::uuid[]) WITH ORDINALITY t(id,ord)',
      ' JOIN content_assets a ON a.user_id=$1 AND a.content_asset_id=t.id WHERE ' + eligibleAsset + '),',
      'removed AS (DELETE FROM asset_graph_recommendations rec WHERE rec.user_id=$1 AND rec.src=$2',
      ' AND NOT EXISTS(SELECT 1 FROM eligible_targets t WHERE t.id=rec.dst)),',
      'inserted AS (INSERT INTO asset_graph_recommendations(user_id,src,dst)',
      ' SELECT $1,$2,id FROM eligible_targets ORDER BY ord ON CONFLICT(user_id,src,dst) DO NOTHING)',
      'SELECT count(*)::int AS count FROM eligible_targets',
    ].join('\n'), [r.user_id, r.object_id, chosen.map(row => row.asset_id)]);
    return result!.count;
  }

  private async publish(r: Claim, chosen: GraphMatch[]): Promise<GraphJobOutcome> {
    return this.database.run(() => transaction(this.pool, async tx => {
      const guard = await this.guard(tx, r);
      if (guard === 'lease_lost') return guard;
      if (guard !== 'current') return this.finishClaim(tx, r, guard);
      const count = await this.replaceRecommendations(tx, r, chosen);
      await tx.query('UPDATE asset_graph_sources SET recommendations_ready=true WHERE user_id=$1 AND asset_id=$2',
        [r.user_id, r.object_id]);
      return this.finishClaim(tx, r, count ? 'completed' : 'empty');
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

    let mentions: GraphMention[];
    let evidence = source.evidence;
    if (source.prepared) {
      const {rows} = await this.database.run(() => this.pool.query<GraphMention>([
        'SELECT kind,match_key,group_key,excerpt FROM asset_graph_mentions',
        'WHERE user_id=$1 AND asset_id=$2 ORDER BY kind,match_key',
      ].join(' '), [r.user_id, r.object_id]), signal);
      mentions = rows;
    } else {
      signal.throwIfAborted();
      const extraction = await extractMentions(source.text, this.generate, scope, signal,
        (r.graph_source.invalidExtractionAttempts ?? 0) > 0);
      ({mentions,evidence} = extraction);
      const prepared = await this.prepare(r, extraction, signal);
      if (prepared !== 'prepared') return prepared;
    }

    signal.throwIfAborted();
    const candidates = await this.database.run(() => findGraphCandidates(this.pool, r.user_id, r.object_id, mentions, evidence), signal);
    const chosen: GraphMatch[] = [];
    if (candidates.length) {
      const ids = await this.select(candidates, {scope, signal, authorize: budget => this.authorize(r, signal, budget)});
      // Honor the reviewer's priority when truncating to five choices.
      const byId = new Map(candidates.map(candidate => [candidate.asset_id, candidate]));
      for (const id of ids) {
        const match = byId.get(id);
        if (!match) continue;
        chosen.push(match);
        byId.delete(id);
        if (chosen.length === 5) break;
      }
    }
    this.logger?.info({event:'asset_graph.candidates',traceId:r.event_id,assetId:r.object_id,
      candidates:candidates.map(candidate => ({assetId:candidate.asset_id,via:candidate.via ?? 'term'})),
      selectedAssetIds:chosen.map(candidate=>candidate.asset_id)}, 'Asset graph candidates reviewed');
    return this.publish(r, chosen);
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
    try { outcome = await this.process(r, signal); }
    catch (error) {
      if (leaseLost(error)) {
        outcome = 'lease_lost';
      } else if (error instanceof JevError) {
        // #348 permits replay only after explicit upstream rejection due to capacity.
        outcome = await this.finish(r, error.retryable ? 'retry' : 'failed', {retryAfterMs: error.retryAfterMs});
        this.logger?.warn({event: 'asset_graph.jev_review_failed', traceId: r.event_id,
          reason: error.code, retryAfterMs: error.retryAfterMs, outcome}, 'Asset graph Jev review interrupted');
      } else if (error instanceof GraphInvalidExtractionError || error instanceof GraphInvalidSelectionError) {
        const extract = error instanceof GraphInvalidExtractionError;
        const invalid = extract ? 'invalidExtractionAttempts' : 'invalidSelectionAttempts';
        const attempt = (r.graph_source[invalid] ?? 0) + 1;
        outcome = await this.finish(r, attempt >= 2 ? 'failed' : 'retry', {invalid});
        this.logger?.warn({event: extract ? 'asset_graph.extraction_invalid' : 'asset_graph.selection_invalid',
          traceId: r.event_id, reason: error.reason, attempt, outcome}, 'Invalid asset graph model output');
      } else {
        const authorizationLost = error instanceof DomainError && error.statusCode === 401;
        const permanent = error instanceof GraphAgentRequestError && !error.retryable;
        outcome = await this.finish(r, authorizationLost ? 'authorization_lost' : permanent ? 'failed' : 'retry');
        this.logger?.warn({event: 'asset_graph.job_error', traceId: r.event_id, outcome,
          reason: signal.aborted ? 'interrupted' : error instanceof GraphAgentRequestError ? error.message : 'processing_error'},
        'Asset graph processing interrupted');
      }
    }
    this.record(outcome, started);
    return true;
  }

  private record(outcome: GraphJobOutcome, started: number) {
    observeTaskMetrics(this.metrics, m => m.recordGraphJob?.(outcome, (performance.now() - started) / 1000));
  }
}
