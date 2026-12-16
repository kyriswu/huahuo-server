import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import { DomainError, transaction, type Scope } from '../identity/store.js';
import { acceptsGraphOutline, originalSql, type GraphSource } from '../content-assets/graph-source.js';
import { documentImportSql } from '../content-assets/file-formats.js';
import { replaceContentAssetImages } from '../content-assets/content-asset-word-count.js';
import { snapshotForSource } from '../kb/profile.js';
import { documentRecallFilter, readDocumentMatches, readOutlineMatches, type GraphMatch } from './candidates.js';
import { extractPhrases, GraphAgentRequestError, graphGenerator, selectCandidates, type GraphSearch } from './matcher.js';
type Receipt = {
  event_id: string;
  user_id: string;
  object_id: string;
  graph_source: GraphSource & {
    phrases?: string[];
  };
  graph_attempts: number;
};
type Claim = Receipt & {
  lease: string;
};
const documentSourceChars = 50_000;
const ready = `e.graph_due_at<=now()
 AND NOT EXISTS(SELECT 1 FROM asset_graph_accounts g WHERE g.user_id=e.user_id AND g.lease_until>now())`;
// A committed graph receipt can wait beyond the access token used to submit it.
async function verifyJobAuthorization(db: Pick<pg.PoolClient, 'query'>, scope: Scope) {
  const result = await db.query(`SELECT 1 FROM user_sessions s JOIN users u ON u.id=s.user_id
  WHERE s.id=$1 AND s.user_id=$2 AND s.revoked_at IS NULL AND s.expires_at>now()
   AND u.status='active' AND u.deleted_at IS NULL`, [scope.sessionId, scope.userId]);
  if (!result.rowCount)
    throw new DomainError(401, 'AUTH_SESSION_EXPIRED');
}
export class GraphProcessor {
  constructor(private pool: pg.Pool, private config: AppConfig, private index: GraphSearch, private generate = graphGenerator(config)) { }
  private async claim(): Promise<Claim | undefined> {
    if (!this.config.assetGraphEnabled) return;
    return transaction(this.pool, async (tx) => {
      const { rows: [r] } = await tx.query<Receipt>(`SELECT e.event_id,e.user_id,e.object_id,e.graph_source,e.graph_attempts
    FROM content_events e WHERE ${ready} ORDER BY e.graph_due_at,e.occurred_at,e.event_id LIMIT 1
    FOR UPDATE OF e SKIP LOCKED`);
      if (!r)
        return;
      const lease = randomUUID();
      const locked = await tx.query(`INSERT INTO asset_graph_accounts(user_id,lease,lease_until) VALUES($1,$2,now()+interval '2 minutes')
    ON CONFLICT(user_id) DO UPDATE SET lease=excluded.lease,lease_until=excluded.lease_until
    WHERE asset_graph_accounts.lease_until IS NULL OR asset_graph_accounts.lease_until<=now() RETURNING user_id`, [r.user_id, lease]);
      if (!locked.rowCount)
        return;
      // Leave due receipts below the retirement threshold understood by the preceding Worker.
      await tx.query(`UPDATE content_events SET graph_due_at=now()+interval '2 minutes',
    graph_attempts=LEAST(graph_attempts+1,2) WHERE event_id=$1`, [r.event_id]);
      return { ...r, lease };
    });
  }
  private scope(r: Receipt): Scope {
    return { userId: r.user_id, sessionId: r.graph_source.session, authMethod: r.graph_source.method, traceId: r.event_id };
  }
  private async source(db: Pick<pg.PoolClient, 'query'>, r: Receipt, lock = false) {
    const s = r.graph_source;
    const text = lock ? "''" : s.part === 'raw' ? `left(p.content_markdown,${documentSourceChars})` : 'p.content_markdown';
    const { rows: [row] } = await db.query<{text: string; asset_kind: string}>(`SELECT ${text} AS text,a.asset_kind FROM content_assets a
   JOIN content_asset_parts p ON p.content_asset_id=a.content_asset_id AND p.part=$3 AND p.part_revision_id=$4
   WHERE a.user_id=$1 AND a.content_asset_id=$2 AND a.state='active' AND NOT ${documentImportSql('a')} AND
    (($3='outline' AND a.selected_outline_run_id=$5) OR ($3='raw' AND a.asset_kind='image' AND EXISTS
     (SELECT 1 FROM (${originalSql}) f WHERE f.resource_id=$6 AND f.object_version=$7)))
   ${lock ? 'FOR SHARE OF a,p' : ''}`, [r.user_id, r.object_id, s.part, s.revision, s.run ?? null, s.resource ?? null, s.objectVersion ?? null]);
    if (!row) return undefined;
    if (s.part === 'outline') {
      return await acceptsGraphOutline(db, r.user_id, r.object_id, row.asset_kind) ? row.text : undefined;
    }
    // PostgreSQL left counts code points; the App source window counts UTF-16 units.
    const bounded = row.text.slice(0, documentSourceChars).replace(/[\uD800-\uDBFF]$/u, '');
    return row.asset_kind === 'image' ? replaceContentAssetImages(bounded, '') : bounded;
  }
  private async finish(r: Claim, retry = false) {
    const retryDelaySeconds = retry ? ([10, 30][r.graph_attempts] ?? 120) : null;
    await transaction(this.pool, async (tx) => {
      const changed = await tx.query('UPDATE asset_graph_accounts SET lease=NULL,lease_until=NULL WHERE user_id=$1 AND lease=$2', [r.user_id, r.lease]);
      if (changed.rowCount)
        await tx.query(`UPDATE content_events SET graph_due_at=now()+$2::integer*interval '1 second',
    graph_source=CASE WHEN $2::integer IS NULL THEN graph_source-'phrases' ELSE graph_source END
    WHERE event_id=$1`, [r.event_id, retryDelaySeconds]);
    });
  }
  private async sync(user: string, id: string, signal: AbortSignal) {
    const { rows: [profile] } = await this.pool.query<{
      source_revision: string; resource_id: string | null; outline: string | null;
    }>(`SELECT p.source_revision,p.resource_id,outline.content_markdown AS outline
    FROM asset_graph_profiles p
    LEFT JOIN content_assets a ON a.user_id=p.user_id AND a.content_asset_id=p.asset_id AND a.state='active'
    LEFT JOIN content_asset_parts outline ON outline.content_asset_id=a.content_asset_id
      AND outline.part='outline' AND outline.part_revision_id=p.source_revision
    WHERE p.user_id=$1 AND p.asset_id=$2 AND p.index_pending`, [user, id]);
    if (!profile)
      return;
    if (profile.resource_id === null)
      await this.index.sync(user, id, profile.source_revision, profile.outline ?? '', signal);
    await this.pool.query('UPDATE asset_graph_profiles SET index_pending=false WHERE user_id=$1 AND asset_id=$2 AND source_revision=$3',
      [user, id, profile.source_revision]);
  }
  private async match(r: Claim, phrases: string[], signal: AbortSignal): Promise<GraphMatch[]> {
    const documentIndex = snapshotForSource(this.config, 'content_asset', 'markdown');
    const outlines = await this.pool.query(`SELECT 1 FROM asset_graph_visible_profiles p JOIN content_assets a ON a.user_id=p.user_id AND a.content_asset_id=p.asset_id
      WHERE p.user_id=$1 AND p.asset_id<>$2 AND p.resource_id IS NULL AND p.has_outline AND NOT p.index_pending
        AND NOT ${documentImportSql('a')} LIMIT 1`, [r.user_id, r.object_id]);
    const documentScope = await documentRecallFilter(this.pool, r.user_id, r.object_id, documentIndex);
    const {outlinePoints, documentPoints} = await this.index.find(r.user_id, phrases.join('\n'), Boolean(outlines.rowCount), documentScope, signal);

    const [outlineMatches, documentMatches] = await Promise.all([
      readOutlineMatches(this.pool, r.user_id, r.object_id, outlinePoints),
      readDocumentMatches(this.pool, r.user_id, r.object_id, documentIndex, documentPoints),
    ]);
    // Leave space for document hits when many outlines match.
    const ranked = [...outlineMatches.slice(0, 4), ...documentMatches, ...outlineMatches.slice(4)];
    const candidates = [...new Map(ranked.map(candidate => [candidate.asset_id, candidate])).values()].slice(0, 8);
    if (!candidates.length) return [];
    const scope = this.scope(r);
    await verifyJobAuthorization(this.pool, scope);
    const selected = await selectCandidates(phrases, candidates, this.generate, scope, signal);
    return candidates.filter(candidate => selected.includes(candidate.asset_id));
  }
  private async publish(r: Claim, hasOutline: boolean, chosen: GraphMatch[]) {
    return transaction(this.pool, async (tx) => {
      const { rows: [owner] } = await tx.query('SELECT lease FROM asset_graph_accounts WHERE user_id=$1 FOR UPDATE', [r.user_id]);
      if (owner?.lease !== r.lease)
        return false;
      await verifyJobAuthorization(tx, this.scope(r));
      if (await this.source(tx, r, true) === undefined)
        return false;
      const s = r.graph_source;
      const { rows: [profile] } = await tx.query(`INSERT INTO asset_graph_profiles(user_id,asset_id,source_revision,resource_id,object_version,has_outline)
    VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(user_id,asset_id) DO UPDATE
    SET epoch=asset_graph_profiles.epoch+CASE WHEN (excluded.resource_id IS NULL AND NOT excluded.has_outline) OR
     (excluded.resource_id IS NOT NULL AND asset_graph_profiles.source_revision<>excluded.source_revision) OR
     (asset_graph_profiles.resource_id,asset_graph_profiles.object_version) IS DISTINCT FROM (excluded.resource_id,excluded.object_version) THEN 1 ELSE 0 END,
    source_revision=excluded.source_revision,resource_id=excluded.resource_id,object_version=excluded.object_version,
    has_outline=excluded.has_outline,index_pending=true,published_at=now() RETURNING epoch`, [r.user_id, r.object_id, s.revision, s.resource ?? null, s.objectVersion ?? null, hasOutline]);
      const others = await tx.query<{asset_id: string; epoch: string; source_revision: string}>(`SELECT p.asset_id,p.epoch,p.source_revision FROM asset_graph_visible_profiles p
    JOIN content_assets a ON a.user_id=p.user_id AND a.content_asset_id=p.asset_id
    WHERE p.user_id=$1 AND p.asset_id=ANY($2::uuid[]) AND NOT ${documentImportSql('a')}`, [r.user_id, chosen.map(c => c.asset_id)]);
      const next = others.rows.filter(c => chosen.some(old => c.asset_id === old.asset_id && c.source_revision === old.source_revision));
      const old = await tx.query<{
        other: string;
      }>(`SELECT asset_hi AS other FROM asset_graph_edges WHERE user_id=$1 AND asset_lo=$2 AND (support_mask & 1)<>0
    UNION ALL SELECT asset_lo FROM asset_graph_edges WHERE user_id=$1 AND asset_hi=$2 AND (support_mask & 2)<>0`, [r.user_id, r.object_id]);
      for (const { other } of old.rows) {
        if (next.some(c => c.asset_id === other))
          continue;
        const lo = r.object_id < other, params = [r.user_id, lo ? r.object_id : other, lo ? other : r.object_id, lo ? 1 : 2];
        await tx.query('DELETE FROM asset_graph_edges WHERE user_id=$1 AND asset_lo=$2 AND asset_hi=$3 AND support_mask=$4', params);
        await tx.query('UPDATE asset_graph_edges SET support_mask=support_mask # $4::smallint WHERE user_id=$1 AND asset_lo=$2 AND asset_hi=$3 AND support_mask=3', params);
      }
      for (const c of next) {
        const lo = r.object_id < c.asset_id;
        await tx.query(`INSERT INTO asset_graph_edges(user_id,asset_lo,asset_hi,support_mask,lo_epoch,hi_epoch) VALUES($1,$2,$3,$4,$5,$6)
     ON CONFLICT(user_id,asset_lo,asset_hi) DO UPDATE SET support_mask=CASE WHEN
     (asset_graph_edges.lo_epoch,asset_graph_edges.hi_epoch)=(excluded.lo_epoch,excluded.hi_epoch)
     THEN asset_graph_edges.support_mask | excluded.support_mask ELSE excluded.support_mask END,
     lo_epoch=excluded.lo_epoch,hi_epoch=excluded.hi_epoch`, [r.user_id, lo ? r.object_id : c.asset_id, lo ? c.asset_id : r.object_id, lo ? 1 : 2, lo ? profile.epoch : c.epoch, lo ? c.epoch : profile.epoch]);
      }
      await tx.query('UPDATE asset_graph_accounts SET version=version+1 WHERE user_id=$1', [r.user_id]);
      return true;
    });
  }
  async run(signal: AbortSignal): Promise<boolean> {
    const r = await this.claim();
    if (!r)
      return false;
    try {
      const scope = this.scope(r);
      await verifyJobAuthorization(this.pool, scope);
      const source = await this.source(this.pool, r);
      if (source !== undefined) {
        const { rows: [previous] } = await this.pool.query('SELECT source_revision,resource_id,object_version FROM asset_graph_profiles WHERE user_id=$1 AND asset_id=$2', [r.user_id, r.object_id]);
        if (previous?.source_revision !== r.graph_source.revision || previous.resource_id !== (r.graph_source.resource ?? null)
          || previous.object_version !== (r.graph_source.objectVersion ?? null)) {
          let phrases = r.graph_source.phrases;
          if (!phrases) {
            phrases = await extractPhrases(source, this.generate, scope, signal);
            // Keep a completed extraction across retrieval and selection retries.
            const saved = await this.pool.query(`UPDATE content_events e SET graph_source=jsonb_set(e.graph_source,'{phrases}',$3::jsonb)
       FROM asset_graph_accounts g WHERE e.event_id=$1 AND g.user_id=e.user_id AND g.lease=$2`, [r.event_id, r.lease, JSON.stringify(phrases)]);
            if (!saved.rowCount)
              return true;
          }
          const chosen = phrases.length ? await this.match(r, phrases, signal) : [];
          await this.publish(r, r.graph_source.part === 'outline' && Boolean(source.trim()), chosen);
        }
        await this.sync(r.user_id, r.object_id, signal);
      }
      await this.finish(r);
    }
    catch (error) {
      const authorizationLost = error instanceof DomainError && error.statusCode === 401;
      const retry = error instanceof GraphAgentRequestError
        ? error.retryable
        : !authorizationLost && (signal.aborted || r.graph_attempts < 2);
      await this.finish(r, retry);
      throw error;
    }
    return true;
  }
}
