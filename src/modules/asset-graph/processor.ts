import { randomUUID } from 'node:crypto';
import { GraphBudgetExhausted } from './budget.js';
import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import { DomainError, transaction, type Scope } from '../identity/store.js';
import { acceptsGraphOutline, originalSql, type GraphSource } from '../content-assets/graph-source.js';
import { snapshotForSource } from '../kb/profile.js';
import { documentRecallFilter, readDocumentMatches } from './document-candidates.js';
import { extractPhrases, graphGenerator, selectCandidates, type GraphSearch } from './matcher.js';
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
type Candidate = {
  asset_id: string;
  phrases: string[];
  source_revision: string;
  resource_id: string | null;
};
const documentSourceChars = 50_000;
const ready = `e.graph_due_at<=now() AND ($1::boolean OR e.user_id::text=ANY($2::text[]))
 AND NOT EXISTS(SELECT 1 FROM asset_graph_accounts g WHERE g.user_id=e.user_id AND g.lease_until>now())`;
const ids = (list: string[]) => list.filter(id => /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(id));
async function verifySession(db: Pick<pg.PoolClient, 'query'>, scope: Scope) {
  const result = await db.query(`SELECT 1 FROM user_sessions s JOIN users u ON u.id=s.user_id
  WHERE s.id=$1 AND s.user_id=$2 AND s.revoked_at IS NULL AND s.expires_at>now() AND s.access_expires_at>now()
   AND u.status='active' AND u.deleted_at IS NULL`, [scope.sessionId, scope.userId]);
  if (!result.rowCount)
    throw new DomainError(401, 'AUTH_SESSION_EXPIRED');
}
export class GraphProcessor {
  constructor(private pool: pg.Pool, private config: AppConfig, private index: GraphSearch, private generate = graphGenerator(config)) { }
  private async claim(): Promise<Claim | undefined> {
    const allowed = this.config.assetGraphAccounts ?? [];
    return transaction(this.pool, async (tx) => {
      const { rows: [r] } = await tx.query<Receipt>(`SELECT e.event_id,e.user_id,e.object_id,e.graph_source,e.graph_attempts
    FROM content_events e WHERE ${ready} ORDER BY e.graph_due_at,e.occurred_at,e.event_id LIMIT 1
    FOR UPDATE OF e SKIP LOCKED`, [allowed.includes('*'), allowed]);
      if (!r)
        return;
      const lease = randomUUID();
      const locked = await tx.query(`INSERT INTO asset_graph_accounts(user_id,lease,lease_until) VALUES($1,$2,now()+interval '2 minutes')
    ON CONFLICT(user_id) DO UPDATE SET lease=excluded.lease,lease_until=excluded.lease_until
    WHERE asset_graph_accounts.lease_until IS NULL OR asset_graph_accounts.lease_until<=now() RETURNING user_id`, [r.user_id, lease]);
      if (!locked.rowCount)
        return;
      // Reserve recovery for at most two abandoned attempts, including abrupt worker exits.
      await tx.query(`UPDATE content_events SET graph_due_at=CASE WHEN graph_attempts<2 THEN now()+interval '2 minutes' END,
    graph_attempts=graph_attempts+1 WHERE event_id=$1`, [r.event_id]);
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
   WHERE a.user_id=$1 AND a.content_asset_id=$2 AND a.state='active' AND
    (($3='outline' AND a.selected_outline_run_id=$5) OR ($3='raw' AND EXISTS
     (SELECT 1 FROM (${originalSql}) f WHERE f.resource_id=$6 AND f.object_version=$7)))
   ${lock ? 'FOR SHARE OF a,p' : ''}`, [r.user_id, r.object_id, s.part, s.revision, s.run ?? null, s.resource ?? null, s.objectVersion ?? null]);
    if (!row) return undefined;
    if (s.part === 'outline') {
      return await acceptsGraphOutline(db, r.user_id, r.object_id, row.asset_kind) ? row.text : undefined;
    }
    // PostgreSQL left counts code points; the App source window counts UTF-16 units.
    return row.text.slice(0, documentSourceChars).replace(/[\uD800-\uDBFF]$/u, '');
  }
  private async finish(r: Claim, retry = false, budget = false) {
    await transaction(this.pool, async (tx) => {
      const changed = await tx.query('UPDATE asset_graph_accounts SET lease=NULL,lease_until=NULL WHERE user_id=$1 AND lease=$2', [r.user_id, r.lease]);
      if (changed.rowCount)
        await tx.query(`UPDATE content_events SET graph_due_at=CASE
    WHEN $3::boolean THEN date_trunc('day',now(),'UTC')+interval '1 day'
    WHEN $2::boolean THEN now()+interval '10 seconds'*graph_attempts ELSE NULL END,
    graph_source=CASE WHEN $2::boolean OR $3::boolean THEN graph_source ELSE graph_source-'phrases' END,
    graph_attempts=graph_attempts-CASE WHEN $3::boolean THEN 1 ELSE 0 END WHERE event_id=$1`, [r.event_id, retry && r.graph_attempts < 2, budget]);
    });
  }
  private async sync(user: string, id: string, signal: AbortSignal) {
    const { rows: [p] } = await this.pool.query(`SELECT p.source_revision,p.phrases,p.resource_id,a.asset_kind,a.created_at,a.updated_at,
    v.asset_id AS visible FROM asset_graph_profiles p LEFT JOIN content_assets a ON a.content_asset_id=p.asset_id AND a.user_id=p.user_id
    LEFT JOIN asset_graph_visible_profiles v ON v.user_id=p.user_id AND v.asset_id=p.asset_id
    WHERE p.user_id=$1 AND p.asset_id=$2 AND p.index_pending`, [user, id]);
    if (!p)
      return;
    if (p.resource_id === null) {
      await this.index.sync(user, id, p.visible ? p.phrases.join('\n') : '', signal, p.visible ?
        {assetKind: p.asset_kind, createdAt: p.created_at.getTime(), updatedAt: p.updated_at.getTime(), buildId: p.source_revision} : undefined);
    }
    await this.pool.query('UPDATE asset_graph_profiles SET index_pending=false WHERE user_id=$1 AND asset_id=$2 AND source_revision=$3', [user, id, p.source_revision]);
  }
  private async match(r: Claim, phrases: string[], signal: AbortSignal): Promise<Candidate[]> {
    const scope = this.scope(r);
    const documentIndex = snapshotForSource(this.config, 'content_asset', 'markdown');
    const recent = await this.pool.query<Pick<Candidate, 'asset_id' | 'phrases'>>(`SELECT asset_id,phrases FROM asset_graph_visible_profiles
      WHERE user_id=$1 AND asset_id<>$2 AND resource_id IS NULL ORDER BY published_at DESC,asset_id LIMIT 8`, [r.user_id, r.object_id]);
    const documentScope = await documentRecallFilter(this.pool, r.user_id, r.object_id, documentIndex);
    const {outlineIds, documentPoints} = await this.index.find(r.user_id, phrases.join('\n'), Boolean(recent.rowCount), documentScope, signal);

    // Exact phrases cover newly published outlines while vector writes become visible.
    const exact = recent.rows.filter(c => phrases.some(p => c.phrases.includes(p))).map(c => c.asset_id);
    const outlines = [...new Set([...exact, ...ids(outlineIds)])].filter(id => id !== r.object_id);
    const documents = await readDocumentMatches(this.pool, r.user_id, r.object_id, documentIndex, documentPoints);
    const evidence = new Map(documents.map(match => [match.asset_id, match]));
    // Reserve room for document hits even when the short-phrase index has many matches.
    const ranked = [...new Set([...outlines.slice(0, 4), ...evidence.keys(), ...outlines])];
    if (!ranked.length) return [];
    const { rows } = await this.pool.query<Candidate>(`SELECT asset_id,phrases,resource_id,source_revision FROM asset_graph_visible_profiles
      WHERE user_id=$1 AND asset_id=ANY($2::uuid[]) ORDER BY array_position($2::uuid[],asset_id)`, [r.user_id, ranked]);
    const candidates = rows.flatMap<Candidate & {excerpt?: string}>(row => {
      if (row.resource_id === null) return [row];
      const match = evidence.get(row.asset_id);
      return match?.source_revision === row.source_revision ? [{...row, excerpt: match.excerpt}] : [];
    }).slice(0, 8);
    if (!candidates.length) return [];
    await verifySession(this.pool, scope);
    const selected = await selectCandidates(phrases, candidates, this.generate, scope, signal);
    return candidates.filter(candidate => selected.includes(candidate.asset_id));
  }
  private async publish(r: Claim, phrases: string[], chosen: Candidate[]) {
    return transaction(this.pool, async (tx) => {
      const { rows: [owner] } = await tx.query('SELECT lease FROM asset_graph_accounts WHERE user_id=$1 FOR UPDATE', [r.user_id]);
      if (owner?.lease !== r.lease)
        return false;
      await verifySession(tx, this.scope(r));
      if (await this.source(tx, r, true) === undefined)
        return false;
      const s = r.graph_source;
      const { rows: [profile] } = await tx.query(`INSERT INTO asset_graph_profiles(user_id,asset_id,source_revision,resource_id,object_version,phrases)
    VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(user_id,asset_id) DO UPDATE
    SET epoch=asset_graph_profiles.epoch+CASE WHEN cardinality(excluded.phrases)=0 OR
     (excluded.resource_id IS NOT NULL AND asset_graph_profiles.source_revision<>excluded.source_revision) OR
     (asset_graph_profiles.resource_id,asset_graph_profiles.object_version) IS DISTINCT FROM (excluded.resource_id,excluded.object_version) THEN 1 ELSE 0 END,
    source_revision=excluded.source_revision,resource_id=excluded.resource_id,object_version=excluded.object_version,
    phrases=excluded.phrases,index_pending=true,published_at=now() RETURNING epoch`, [r.user_id, r.object_id, s.revision, s.resource ?? null, s.objectVersion ?? null, phrases]);
      const others = await tx.query<{asset_id: string; epoch: string; source_revision: string}>(`SELECT asset_id,epoch,source_revision FROM asset_graph_visible_profiles
    WHERE user_id=$1 AND asset_id=ANY($2::uuid[])`, [r.user_id, chosen.map(c => c.asset_id)]);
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
      await verifySession(this.pool, scope);
      const source = await this.source(this.pool, r);
      if (source !== undefined) {
        const { rows: [previous] } = await this.pool.query('SELECT source_revision,resource_id,object_version FROM asset_graph_profiles WHERE user_id=$1 AND asset_id=$2', [r.user_id, r.object_id]);
        if (previous?.source_revision !== r.graph_source.revision || previous.resource_id !== (r.graph_source.resource ?? null)
          || previous.object_version !== (r.graph_source.objectVersion ?? null)) {
          let phrases = r.graph_source.phrases;
          if (!phrases) {
            phrases = await extractPhrases(source, this.generate, scope, signal);
            // Keep a completed extraction while retrieval, selection or tomorrow's budget is pending.
            const saved = await this.pool.query(`UPDATE content_events e SET graph_source=jsonb_set(e.graph_source,'{phrases}',$3::jsonb)
       FROM asset_graph_accounts g WHERE e.event_id=$1 AND g.user_id=e.user_id AND g.lease=$2`, [r.event_id, r.lease, JSON.stringify(phrases)]);
            if (!saved.rowCount)
              return true;
          }
          const chosen = phrases.length ? await this.match(r, phrases, signal) : [];
          await this.publish(r, phrases, chosen);
        }
        await this.sync(r.user_id, r.object_id, signal);
      }
      await this.finish(r);
    }
    catch (error) {
      const failedModel = error instanceof Error && error.message === 'ASSET_GRAPH_AGENT_FAILED';
      await this.finish(r, !(error instanceof DomainError && error.statusCode === 401) && !failedModel, error instanceof GraphBudgetExhausted);
      throw error;
    }
    return true;
  }
}
