import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import { DomainError, transaction, type Scope } from '../identity/store.js';
import { graphEligibleAssetSql, type GraphSource } from '../content-assets/graph-source.js';
import { photoIdentitySql } from '../content-assets/photo-gallery.js';
import { currentGraphCandidates, findGraphCandidates, type GraphMatch } from './candidates.js';
import { extractMentions, GraphAgentRequestError, graphGenerator, graphSourceMaxChars, selectCandidates, type GraphMention } from './matcher.js';

type Receipt = {
  event_id: string;
  user_id: string;
  object_id: string;
  graph_source: GraphSource;
  graph_attempts: number;
};
type Claim = Receipt & {lease: string};
type SourceProfile = {
  source_revision: string;
  part: 'outline' | 'raw';
  outline_run_id: string | null;
  photo_identity: string | null;
  recommendations_ready: boolean;
};
type Outcome = 'completed' | 'empty' | 'superseded' | 'authorization_lost' | 'failed' | 'prepared' | 'retry';
type Database = Pick<pg.PoolClient, 'query'>;
const eligibleAsset = graphEligibleAssetSql('a');
const ready = "e.graph_due_at<=now() AND e.graph_source IS NOT NULL AND NOT EXISTS(" +
  "SELECT 1 FROM asset_graph_accounts g WHERE g.user_id=e.user_id AND g.lease_until>now())";

// A committed receipt can wait beyond the access token used to submit it.
async function verifyJobAuthorization(db: Database, scope: Scope) {
  const result = await db.query(
    "SELECT 1 FROM user_sessions s JOIN users u ON u.id=s.user_id " +
    "WHERE s.id=$1 AND s.user_id=$2 AND s.revoked_at IS NULL AND s.expires_at>now() " +
    "AND u.status='active' AND u.deleted_at IS NULL", [scope.sessionId, scope.userId],
  );
  if (!result.rowCount) throw new DomainError(401, 'AUTH_SESSION_EXPIRED');
}

function sourceParams(source: GraphSource) {
  return {run: source.part === 'outline' ? source.run : null,
    photo: source.part === 'raw' ? source.photoIdentity : null};
}

export class GraphProcessor {
  constructor(private pool: pg.Pool, private config: AppConfig,
    private generate = graphGenerator(config), private select = selectCandidates) {}

  private async claim(): Promise<Claim | undefined> {
    if (!this.config.assetGraphEnabled || this.config.assetGraphCompute === false) return;
    return transaction(this.pool, async tx => {
      const {rows: [receipt]} = await tx.query<Receipt>(
        "SELECT e.event_id,e.user_id,e.object_id,e.graph_source,e.graph_attempts FROM content_events e WHERE " + ready +
        " ORDER BY e.graph_due_at,e.occurred_at,e.event_id LIMIT 1 FOR UPDATE OF e SKIP LOCKED",
      );
      if (!receipt) return;
      const lease = randomUUID();
      const locked = await tx.query([
        "INSERT INTO asset_graph_accounts(user_id,lease,lease_until) VALUES($1,$2,now()+interval '2 minutes')",
        "ON CONFLICT(user_id) DO UPDATE SET lease=excluded.lease,lease_until=excluded.lease_until",
        "WHERE asset_graph_accounts.lease_until IS NULL OR asset_graph_accounts.lease_until<=now() RETURNING user_id",
      ].join(' '), [receipt.user_id, lease]);
      if (!locked.rowCount) return;
      await tx.query("UPDATE content_events SET graph_due_at=now()+interval '2 minutes', " +
        "graph_attempts=LEAST(graph_attempts+1,3),graph_outcome=NULL WHERE event_id=$1", [receipt.event_id]);
      return {...receipt, lease};
    });
  }

  private scope(r: Receipt): Scope {
    return {userId: r.user_id, sessionId: r.graph_source.session, authMethod: r.graph_source.method, traceId: r.event_id};
  }

  private async source(db: Database, r: Receipt, lock = false) {
    const s = r.graph_source, {run, photo} = sourceParams(s);
    if (s.part === 'raw' && !photo || s.part === 'outline' && !run) return;
    const text = lock ? "''" : "left(p.content_markdown," + graphSourceMaxChars + ")";
    const {rows: [row]} = await db.query<{text: string}>([
      "SELECT " + text + " AS text FROM content_assets a JOIN content_asset_parts p",
      " ON p.content_asset_id=a.content_asset_id AND p.part=$3 AND p.part_revision_id=$4",
      "WHERE a.user_id=$1 AND a.content_asset_id=$2 AND " + eligibleAsset,
      "AND (($3='outline' AND a.asset_kind<>'image' AND a.selected_outline_run_id=$5)",
      " OR ($3='raw' AND a.asset_kind='image' AND " + photoIdentitySql('a') + "=$6))",
      lock ? "FOR SHARE OF a,p" : "",
    ].join('\n'), [r.user_id, r.object_id, s.part, s.revision, run, photo]);
    // Positions are later stored in PostgreSQL code points; the input window is
    // bounded by the same UTF-16 limit as the existing asset source contract.
    return row?.text.slice(0, graphSourceMaxChars).replace(/[\uD800-\uDBFF]$/u, '');
  }

  private async finish(r: Claim, outcome: Outcome) {
    const delay = outcome === 'retry' ? ([10, 30][r.graph_attempts] ?? 120) : outcome === 'prepared' ? 0 : null;
    const terminal = outcome === 'retry' || outcome === 'prepared' ? null : outcome;
    await transaction(this.pool, async tx => {
      const changed = await tx.query(
        'UPDATE asset_graph_accounts SET lease=NULL,lease_until=NULL WHERE user_id=$1 AND lease=$2', [r.user_id, r.lease],
      );
      if (!changed.rowCount) return;
      await tx.query([
        "UPDATE content_events SET graph_due_at=now()+$2::integer*interval '1 second',graph_outcome=$3,",
        "graph_attempts=CASE WHEN $4::boolean THEN 0 ELSE graph_attempts END WHERE event_id=$1",
      ].join(' '), [r.event_id, delay, terminal, outcome === 'prepared']);
    });
  }

  private async ownsCurrentSource(tx: pg.PoolClient, r: Claim) {
    const {rows: [owner]} = await tx.query<{lease: string}>(
      'SELECT lease FROM asset_graph_accounts WHERE user_id=$1 AND lease_until>now() FOR UPDATE', [r.user_id],
    );
    if (owner?.lease !== r.lease) return false;
    await verifyJobAuthorization(tx, this.scope(r));
    return await this.source(tx, r, true) !== undefined;
  }

  private async prepare(r: Claim, mentions: GraphMention[]) {
    return transaction(this.pool, async tx => {
      if (!await this.ownsCurrentSource(tx, r)) return false;
      const s = r.graph_source, {run, photo} = sourceParams(s);
      await tx.query([
        'INSERT INTO asset_graph_sources(user_id,asset_id,source_revision,part,outline_run_id,photo_identity)',
        'VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(user_id,asset_id) DO UPDATE SET',
        'source_revision=excluded.source_revision,part=excluded.part,outline_run_id=excluded.outline_run_id,',
        'photo_identity=excluded.photo_identity,recommendations_ready=false',
      ].join(' '), [r.user_id, r.object_id, s.revision, s.part, run, photo]);
      await tx.query('DELETE FROM asset_graph_mentions WHERE user_id=$1 AND asset_id=$2', [r.user_id, r.object_id]);
      if (mentions.length) await tx.query([
        'INSERT INTO asset_graph_mentions(user_id,asset_id,kind,match_key,group_key,evidence_start,evidence_length)',
        'SELECT $1,$2,m.kind,m.match_key,m.group_key,m.evidence_start,m.evidence_length',
        'FROM jsonb_to_recordset($3::jsonb) AS m(kind text,match_key text,group_key text,evidence_start integer,evidence_length integer)',
      ].join(' '), [r.user_id, r.object_id, JSON.stringify(mentions)]);
      return true;
    });
  }

  private async publish(r: Claim, chosen: GraphMatch[]) {
    return transaction(this.pool, async tx => {
      if (!await this.ownsCurrentSource(tx, r)) return;
      const next = await currentGraphCandidates(tx, r.user_id, chosen);
      const {photo} = sourceParams(r.graph_source);
      await tx.query(
        'DELETE FROM asset_graph_recommendations WHERE user_id=$1 AND src=$2 AND NOT(dst=ANY($3::uuid[]))',
        [r.user_id, r.object_id, next.map(row => row.asset_id)],
      );
      if (next.length) await tx.query([
        'INSERT INTO asset_graph_recommendations(user_id,src,dst,src_photo,dst_photo)',
        'SELECT $1,$2,n.asset_id,$3,n.photo_identity FROM unnest($4::uuid[],$5::text[]) n(asset_id,photo_identity)',
        'ON CONFLICT(user_id,src,dst) DO UPDATE SET src_photo=excluded.src_photo,dst_photo=excluded.dst_photo',
        'WHERE (asset_graph_recommendations.src_photo,asset_graph_recommendations.dst_photo)',
        'IS DISTINCT FROM (excluded.src_photo,excluded.dst_photo)',
      ].join(' '), [r.user_id, r.object_id, photo, next.map(row => row.asset_id), next.map(row => row.photo_identity)]);
      await tx.query('UPDATE asset_graph_sources SET recommendations_ready=true WHERE user_id=$1 AND asset_id=$2',
        [r.user_id, r.object_id]);
      return next.length;
    });
  }

  async run(signal: AbortSignal): Promise<boolean> {
    const r = await this.claim();
    if (!r) return false;
    try {
      const scope = this.scope(r);
      await verifyJobAuthorization(this.pool, scope);
      const source = await this.source(this.pool, r);
      if (source === undefined) {
        await this.finish(r, 'superseded');
        return true;
      }
      const {rows: [profile]} = await this.pool.query<SourceProfile>(
        'SELECT * FROM asset_graph_sources WHERE user_id=$1 AND asset_id=$2', [r.user_id, r.object_id],
      );
      const {run, photo} = sourceParams(r.graph_source);
      const prepared = profile?.source_revision === r.graph_source.revision && profile.part === r.graph_source.part
        && profile.outline_run_id === run && profile.photo_identity === photo;
      if (!prepared) {
        const mentions = await extractMentions(source, this.generate, scope, signal);
        const saved = await this.prepare(r, mentions);
        // Continue after already queued extractions in the same account. This
        // also lets a rebuild prepare its input batch before comparing assets.
        await this.finish(r, saved ? 'prepared' : 'superseded');
        return true;
      }
      if (profile.recommendations_ready) {
        const existing = await this.pool.query('SELECT 1 FROM asset_graph_recommendations WHERE user_id=$1 AND src=$2 LIMIT 1',
          [r.user_id,r.object_id]);
        await this.finish(r, existing.rowCount ? 'completed' : 'empty');
        return true;
      }
      const {rows: mentions} = await this.pool.query<GraphMention>([
        'SELECT kind,match_key,group_key,evidence_start,evidence_length FROM asset_graph_mentions',
        'WHERE user_id=$1 AND asset_id=$2 ORDER BY kind,match_key',
      ].join(' '), [r.user_id, r.object_id]);
      const candidates = await findGraphCandidates(this.pool, r.user_id, r.object_id, source, mentions);
      let chosen: GraphMatch[] = [];
      if (candidates.length) {
        await verifyJobAuthorization(this.pool, scope);
        const ids = await this.select(candidates, this.generate, scope, signal);
        chosen = candidates.filter(candidate => ids.includes(candidate.asset_id)).slice(0, 5);
      }
      const published = await this.publish(r, chosen);
      await this.finish(r, published === undefined ? 'superseded' : published ? 'completed' : 'empty');
    } catch (error) {
      const authorizationLost = error instanceof DomainError && error.statusCode === 401;
      const permanent = error instanceof GraphAgentRequestError && !error.retryable;
      await this.finish(r, authorizationLost ? 'authorization_lost' : permanent ? 'failed' : 'retry');
      throw error;
    }
    return true;
  }
}
