import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { FastifyBaseLogger } from 'fastify';
import type { AppConfig } from '../../config/config.js';
import { DomainError, transaction, type Scope } from '../identity/store.js';
import { graphEligibleAssetSql, type GraphSource } from '../content-assets/graph-source.js';
import { currentGraphCandidates, findGraphCandidates, type GraphMatch } from './candidates.js';
import { extractMentions, GraphAgentRequestError, GraphInvalidExtractionError, graphGenerator, graphSourceMaxChars, selectCandidates, type GraphMention } from './matcher.js';

type Receipt = {
  event_id: string;
  user_id: string;
  object_id: string;
  graph_source: GraphSource;
  graph_attempts: number;
};
type Claim = Receipt & {lease: string};
type SourceProfile = {
  source_version: string;
  part: 'outline' | 'raw';
  recommendations_ready: boolean;
};
type Outcome = 'completed' | 'empty' | 'superseded' | 'authorization_lost' | 'failed' | 'prepared' | 'retry';
type Database = Pick<pg.PoolClient, 'query'>;
const eligibleAsset = graphEligibleAssetSql('a');
const ready = "e.graph_due_at<=now() AND e.graph_source IS NOT NULL AND NOT EXISTS(" +
  "SELECT 1 FROM asset_graph_accounts g WHERE g.user_id=e.user_id AND g.lease_until>now())";

// The event was authorized when accepted; a normal logout does not cancel it.
async function verifyJobAuthorization(db: Database, userId: string) {
  const result = await db.query(
    "SELECT 1 FROM users WHERE id=$1 AND status='active' AND deleted_at IS NULL", [userId],
  );
  if (!result.rowCount) throw new DomainError(401, 'AUTH_ACCOUNT_INACTIVE');
}

export class GraphProcessor {
  constructor(private pool: pg.Pool, private config: AppConfig,
    private generate = graphGenerator(config), private select = selectCandidates,
    private logger?: FastifyBaseLogger) {}

  async backlog() {
    const {rows: [backlog]} = await this.pool.query<{pendingCount:number;oldestWaitingSeconds:number}>(`
      SELECT count(*)::int AS "pendingCount",
        coalesce(greatest(0,extract(epoch FROM now()-min(e.graph_due_at))),0)::double precision AS "oldestWaitingSeconds"
      FROM content_events e WHERE ${ready}`);
    return backlog!;
  }

  private async claim(canClaim: () => boolean): Promise<Claim | undefined> {
    if (!this.config.assetGraphEnabled || this.config.assetGraphCompute === false || !canClaim()) return;
    return transaction(this.pool, async tx => {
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
      if (!owner) return;
      if (!canClaim()) {
        await tx.query('UPDATE asset_graph_accounts SET lease=NULL,lease_until=NULL WHERE user_id=$1 AND lease=$2',
          [receipt.user_id, lease]);
        return;
      }
      await tx.query("UPDATE content_events SET graph_due_at=$2, " +
        "graph_attempts=LEAST(graph_attempts+1,3),graph_outcome=NULL WHERE event_id=$1", [receipt.event_id, owner.lease_until]);
      return {...receipt, lease};
    });
  }

  private scope(r: Receipt): Scope {
    return {userId: r.user_id, sessionId: r.graph_source.session, authMethod: r.graph_source.method, traceId: r.event_id};
  }

  private async source(db: Database, r: Receipt, readText: boolean, lock = false) {
    const s = r.graph_source;
    const outline = s.part === 'outline';
    const content = outline ? 'run.result_text' : 'p.content_markdown';
    const text = readText ? `left(${content},${graphSourceMaxChars})` : "''";
    const join = outline
      ? `JOIN ai_template_runs run ON run.id=a.selected_outline_run_id AND run.id=$3
          AND run.user_id=a.user_id AND run.content_asset_id=a.content_asset_id
          AND run.scene_key='content_asset_outline' AND run.state='succeeded'`
      : `JOIN content_asset_parts p ON p.content_asset_id=a.content_asset_id
          AND p.part='raw' AND p.part_revision_id=$3`;
    const kind = outline ? "a.asset_kind<>'image'" : "a.asset_kind='image'";
    const {rows: [row]} = await db.query<{text: string}>([
      `SELECT ${text} AS text FROM content_assets a ${join}`,
      "WHERE a.user_id=$1 AND a.content_asset_id=$2 AND " + eligibleAsset + " AND " + kind,
      lock ? (outline ? "FOR SHARE OF a" : "FOR SHARE OF a,p") : "",
    ].join('\n'), [r.user_id, r.object_id, s.version]);
    // The input window remains bounded by the existing asset source contract.
    return row?.text.slice(0, graphSourceMaxChars).replace(/[\uD800-\uDBFF]$/u, '');
  }

  // Claim and completion take the same locks in the same order: event, then account.
  // Only decide whether the lease is still live after obtaining both locks.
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

  private async finishClaim(tx: pg.PoolClient, r: Claim, outcome: Outcome, invalidExtraction = false) {
    const delay = outcome === 'retry' ? (invalidExtraction ? 10 : [10, 30][r.graph_attempts] ?? 120) : outcome === 'prepared' ? 0 : null;
    const terminal = outcome === 'retry' || outcome === 'prepared' ? null : outcome;
    const live = await tx.query(
      `UPDATE asset_graph_accounts SET lease=NULL,lease_until=NULL
        WHERE user_id=$1 AND lease=$2 AND lease_until>clock_timestamp()`, [r.user_id, r.lease],
    );
    if (live.rowCount !== 1) throw new DomainError(409, 'GRAPH_LEASE_LOST');
    await tx.query([
      "UPDATE content_events SET graph_due_at=clock_timestamp()+$2::integer*interval '1 second',graph_outcome=$3,",
      "graph_attempts=CASE WHEN $4::boolean THEN 0 WHEN $5::boolean THEN $6 ELSE graph_attempts END,",
      "graph_source=CASE WHEN $5::boolean THEN jsonb_set(graph_source,'{invalidExtractionAttempts}',to_jsonb($7::integer),true)",
      "ELSE graph_source END WHERE event_id=$1",
    ].join(' '), [r.event_id, delay, terminal, outcome === 'prepared', invalidExtraction, r.graph_attempts,
      (r.graph_source.invalidExtractionAttempts ?? 0) + 1]);
  }

  private async finish(r: Claim, outcome: Outcome, invalidExtraction = false) {
    await transaction(this.pool, async tx => {
      if (await this.lockClaim(tx, r)) await this.finishClaim(tx, r, outcome, invalidExtraction);
    });
  }

  // Graph data and its receipt are updated atomically. Losing a lease leaves the receipt for recovery.
  private async withCurrentSource(r: Claim, apply: (tx: pg.PoolClient) => Promise<Outcome>) {
    await transaction(this.pool, async tx => {
      if (!await this.lockClaim(tx, r)) return;
      await verifyJobAuthorization(tx, r.user_id);
      const current = await this.source(tx, r, false, true) !== undefined;
      await this.finishClaim(tx, r, current ? await apply(tx) : 'superseded');
    });
  }

  private async prepare(r: Claim, mentions: GraphMention[]) {
    return this.withCurrentSource(r, async tx => {
      const s = r.graph_source;
      await tx.query([
        'INSERT INTO asset_graph_sources(user_id,asset_id,source_version,part)',
        'VALUES($1,$2,$3,$4) ON CONFLICT(user_id,asset_id) DO UPDATE SET',
        'source_version=excluded.source_version,part=excluded.part,',
        'recommendations_ready=false',
      ].join(' '), [r.user_id, r.object_id, s.version, s.part]);
      await tx.query('DELETE FROM asset_graph_mentions WHERE user_id=$1 AND asset_id=$2', [r.user_id, r.object_id]);
      if (mentions.length) await tx.query([
        'INSERT INTO asset_graph_mentions(user_id,asset_id,kind,match_key,group_key,excerpt)',
        'SELECT $1,$2,m.kind,m.match_key,m.group_key,m.excerpt',
        'FROM jsonb_to_recordset($3::jsonb) AS m(kind text,match_key text,group_key text,excerpt text)',
      ].join(' '), [r.user_id, r.object_id, JSON.stringify(mentions)]);
      // Continue after already queued extractions in the same account.
      return 'prepared';
    });
  }

  private async publish(r: Claim, chosen: GraphMatch[]) {
    return this.withCurrentSource(r, async tx => {
      const next = await currentGraphCandidates(tx, r.user_id, chosen);
      await tx.query(
        'DELETE FROM asset_graph_recommendations WHERE user_id=$1 AND src=$2 AND NOT(dst=ANY($3::uuid[]))',
        [r.user_id, r.object_id, next.map(row => row.asset_id)],
      );
      if (next.length) await tx.query([
        'INSERT INTO asset_graph_recommendations(user_id,src,dst)',
        'SELECT $1,$2,asset_id FROM unnest($3::uuid[]) n(asset_id)',
        'ON CONFLICT(user_id,src,dst) DO NOTHING',
      ].join(' '), [r.user_id, r.object_id, next.map(row => row.asset_id)]);
      await tx.query('UPDATE asset_graph_sources SET recommendations_ready=true WHERE user_id=$1 AND asset_id=$2',
        [r.user_id, r.object_id]);
      return next.length ? 'completed' : 'empty';
    });
  }

  async run(signal: AbortSignal, canClaim: () => boolean = () => true): Promise<boolean> {
    const r = await this.claim(() => !signal.aborted && canClaim());
    if (!r) return false;
    try {
      const scope = this.scope(r);
      await verifyJobAuthorization(this.pool, r.user_id);
      const {rows: [profile]} = await this.pool.query<SourceProfile>(
        'SELECT * FROM asset_graph_sources WHERE user_id=$1 AND asset_id=$2', [r.user_id, r.object_id],
      );
      const prepared = profile?.source_version === r.graph_source.version && profile.part === r.graph_source.part;
      const source = await this.source(this.pool, r, !prepared);
      if (source === undefined) {
        // Recheck the source under lock before discarding a persisted receipt.
        await this.withCurrentSource(r, async () => 'retry');
        return true;
      }
      if (!prepared) {
        const mentions = await extractMentions(source, this.generate, scope, signal,
          (r.graph_source.invalidExtractionAttempts ?? 0) > 0);
        await this.prepare(r, mentions);
        return true;
      }
      if (profile.recommendations_ready) {
        await this.withCurrentSource(r, async tx => {
          const existing = await tx.query('SELECT 1 FROM asset_graph_recommendations WHERE user_id=$1 AND src=$2 LIMIT 1',
            [r.user_id, r.object_id]);
          return existing.rowCount ? 'completed' : 'empty';
        });
        return true;
      }
      const {rows: mentions} = await this.pool.query<GraphMention>([
        'SELECT kind,match_key,group_key,excerpt FROM asset_graph_mentions',
        'WHERE user_id=$1 AND asset_id=$2 ORDER BY kind,match_key',
      ].join(' '), [r.user_id, r.object_id]);
      const candidates = await findGraphCandidates(this.pool, r.user_id, r.object_id, mentions);
      let chosen: GraphMatch[] = [];
      if (candidates.length) {
        await verifyJobAuthorization(this.pool, r.user_id);
        const ids = await this.select(candidates, this.generate, scope, signal);
        chosen = candidates.filter(candidate => ids.includes(candidate.asset_id)).slice(0, 5);
      }
      await this.publish(r, chosen);
    } catch (error) {
      if (error instanceof DomainError && error.code === 'GRAPH_LEASE_LOST') return true;
      if (error instanceof GraphInvalidExtractionError) {
        this.logger?.warn({event: 'asset_graph.extraction_invalid', traceId: r.event_id,
          reason: error.reason, attempt: (r.graph_source.invalidExtractionAttempts ?? 0) + 1}, 'Invalid asset graph extraction');
        await this.finish(r, (r.graph_source.invalidExtractionAttempts ?? 0) >= 1 ? 'failed' : 'retry', true);
        throw error;
      }
      const authorizationLost = error instanceof DomainError && error.statusCode === 401;
      const permanent = error instanceof GraphAgentRequestError && !error.retryable;
      await this.finish(r, authorizationLost ? 'authorization_lost' : permanent ? 'failed' : 'retry');
      throw error;
    }
    return true;
  }
}
