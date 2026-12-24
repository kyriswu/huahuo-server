import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { transaction } from '../identity/store.js';
import { worldChanges } from '../external-world/ledger.js';
import { lockDictionary } from '../system-tags/service.js';
import { validateDecision, type Decision, type Tag } from './contracts.js';

export interface Job {
  article_id: string;
  input_hash: string;
  lease_token: string;
  source_keys: string[];
}

export async function loadCatalog(db: pg.Pool | pg.PoolClient): Promise<Tag[]> {
  const result = await db.query<Tag>(`SELECT l.id,p.id AS "parentId",ARRAY[r.name,p.name,l.name] AS path FROM system_tags l
    JOIN system_tags p ON p.id=l.parent_id AND p.enabled
    JOIN system_tags r ON r.id=p.parent_id AND r.enabled AND r.parent_id IS NULL
    WHERE l.enabled ORDER BY l.id`);
  return result.rows;
}

// The singleton row is already locked. Find the first eligible ready event and the high
// water mark in one snapshot. Event timestamps need not follow cursor allocation order.
async function initializeCursor(tx: pg.PoolClient) {
  const result = await tx.query<{cursor_id:string}>(`WITH activation AS (
    SELECT date_trunc('day',now(),'Asia/Shanghai') AS start_at
  )
  UPDATE news_tagging_cursor s SET eligible_from=a.start_at,
    cursor_id=LEAST(NULLIF(s.cursor_id,0), COALESCE(
      (SELECT min(c.cursor_id)-1 FROM world_changes c JOIN world_ingest_items i USING(article_id)
       WHERE c.event_kind='content_ready' AND i.first_seen_at>=a.start_at),
      (SELECT max(cursor_id) FROM world_changes),0))
  FROM activation a WHERE s.singleton RETURNING s.cursor_id`);
  return result.rows[0]!.cursor_id;
}

// Advance the cursor with the jobs and withdrawals. Replaying a page never resets a job.
export function receiveChanges(pool: pg.Pool) {
  return transaction(pool, async tx => {
    const cursor = (await tx.query<{cursor_id:string; eligible_from:Date|null}>(
      'SELECT cursor_id,eligible_from FROM news_tagging_cursor WHERE singleton FOR UPDATE SKIP LOCKED')).rows[0];
    if (!cursor) return 0;
    const after = cursor.eligible_from === null ? await initializeCursor(tx) : cursor.cursor_id;
    const changes = await worldChanges(tx,after);
    const last = changes.at(-1);
    if (!last) return 0;
    const ready = changes.filter(c => c.event_kind === 'content_ready');
    if (ready.length) await tx.query(`INSERT INTO news_tagging_jobs(article_id,input_hash,collection_date)
      SELECT i.article_id,i.input_hash,(i.first_seen_at AT TIME ZONE 'Asia/Shanghai')::date
      FROM unnest($1::bigint[], $2::text[]) AS e(article_id,input_hash)
      JOIN world_ingest_items i ON i.article_id=e.article_id AND i.input_hash=e.input_hash
      JOIN news_tagging_cursor s ON s.singleton AND i.first_seen_at>=s.eligible_from
      WHERE i.revoked_at IS NULL ON CONFLICT(article_id) DO NOTHING`,
      [ready.map(c => c.article_id),ready.map(c => c.input_hash)]);
    const withdrawn = changes.filter(c => c.event_kind === 'withdrawn').map(c => c.article_id);
    if (withdrawn.length) {
      await tx.query(`UPDATE news_tagging_jobs SET state='withdrawn',lease_token=NULL,scores='[]',updated_at=now()
        WHERE article_id=ANY($1::bigint[])`,[withdrawn]);
      await tx.query('DELETE FROM news_article_tags WHERE article_id=ANY($1::bigint[])',[withdrawn]);
    }
    await tx.query('UPDATE news_tagging_cursor SET cursor_id=$1 WHERE singleton',[last.cursor_id]);
    return changes.length;
  });
}

// A running job's due_at is its lease deadline. No DB connection is held during external I/O.
export async function claimJob(pool: pg.Pool): Promise<Job | undefined> {
  const result = await pool.query<Job>(`WITH next AS (
    SELECT j.article_id, array_prepend(i.source_key,i.source_keys) AS sources
    FROM news_tagging_jobs j JOIN world_ingest_items i USING(article_id)
    JOIN news_tagging_cursor s ON s.singleton AND i.first_seen_at>=s.eligible_from
    WHERE j.state IN ('pending','running') AND j.due_at<=now()
      AND i.revoked_at IS NULL AND i.input_hash=j.input_hash
    ORDER BY j.due_at,j.article_id LIMIT 1 FOR UPDATE OF j SKIP LOCKED
  )
  UPDATE news_tagging_jobs j SET state='running',lease_token=$1,
    due_at=clock_timestamp()+interval '90 seconds',updated_at=now()
  FROM next WHERE next.article_id=j.article_id
  RETURNING j.article_id,j.input_hash,j.lease_token,next.sources AS source_keys`,[randomUUID()]);
  return result.rows[0];
}

export async function releaseJob(pool: pg.Pool, job: Job, reason: 'cancelled' | 'failed' | {retryAfterMs:number}) {
  const delayMs = reason==='failed' ? null : reason==='cancelled' ? 0 : reason.retryAfterMs;
  await pool.query(`UPDATE news_tagging_jobs SET
    state=CASE WHEN $3::double precision IS NULL AND attempts>=4 THEN 'failed' ELSE 'pending' END,
    due_at=clock_timestamp() + coalesce($3,10000 * power(2,attempts)) * interval '1 millisecond',
    attempts=attempts + CASE WHEN $3 IS NULL THEN 1 ELSE 0 END, lease_token=NULL, updated_at=now()
    WHERE article_id=$1 AND lease_token=$2`,[job.article_id,job.lease_token,delayMs]);
}

export async function requeueArticle(pool: pg.Pool, articleId: string) {
  const result = await pool.query(`UPDATE news_tagging_jobs j SET state='pending',attempts=0,
    due_at=now(),updated_at=now() FROM world_ingest_items i JOIN news_tagging_cursor s
    ON s.singleton AND i.first_seen_at>=s.eligible_from
    WHERE i.article_id=j.article_id AND i.revoked_at IS NULL AND j.article_id=$1
    AND j.state IN ('tagged','unmatched','insufficient','failed')`, [articleId]);
  return result.rowCount === 1;
}

export function finishJob(pool: pg.Pool, job: Job, catalog: readonly Tag[], version: string, decision: Decision) {
  return transaction(pool, async tx => {
    await lockDictionary(tx);
    const current = await tx.query(`SELECT 1 FROM world_ingest_items
      WHERE article_id=$1 AND input_hash=$2 AND revoked_at IS NULL FOR SHARE`,[job.article_id,job.input_hash]);
    if (!current.rowCount) return false;
    const now = await loadCatalog(tx);
    if (JSON.stringify(now) !== JSON.stringify(catalog)) throw new Error('TAGGING_CATALOG_CHANGED');
    const {scores, selected, insufficient} = validateDecision(decision,now);
    const state = insufficient ? 'insufficient' : selected.length ? 'tagged' : 'unmatched';
    const owned = await tx.query(`UPDATE news_tagging_jobs SET state=$3, classifier=$4, scores=$5,
      lease_token=NULL,updated_at=now()
      WHERE article_id=$1 AND lease_token=$2 AND state='running' AND due_at>clock_timestamp()`,
      [job.article_id,job.lease_token,state,version,JSON.stringify(scores)]);
    if (!owned.rowCount) return false;
    await tx.query('DELETE FROM news_article_tags WHERE article_id=$1',[job.article_id]);
    if (selected.length) {
      const byId = new Map(scores.map(s => [s.tagId,s.score]));
      await tx.query(`INSERT INTO news_article_tags(article_id,tag_id,score)
        SELECT $1, * FROM unnest($2::uuid[], $3::double precision[])`,
        [job.article_id,selected,selected.map(k => byId.get(k))]);
    }
    return true;
  });
}
