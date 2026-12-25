import type pg from 'pg';
import { assertScope, transaction, type Scope } from '../identity/store.js';

export interface Position { seen: string; id: string }
export interface Match {
  id: string;
  hash: string;
  tags: {tagId:string; name:string}[];
}

// Keep the timestamp at PostgreSQL precision: a discovery batch can share one instant.
// first_seen_at is immutable, including after re-fetch, ASR, retagging or withdrawal.
const relations = `
  FROM news_feed_candidates a
  JOIN news_tag_follows f ON f.tag_id=a.tag_id AND f.user_id=$1`;

export function candidates(pool: pg.Pool, scope: Scope, limit: number, before?: Position) {
  return transaction(pool, async tx => {
    await assertScope(tx,scope);
    const follows = await tx.query('SELECT 1 FROM news_tag_follows WHERE user_id=$1 LIMIT 1',[scope.userId]);
    if (!follows.rowCount) return {hasFollows:false, rows:[]};
    const {rows} = await tx.query<Position>(`
      SELECT a.article_id::text id, to_char(a.first_seen_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') seen
      ${relations}
      WHERE ($2::timestamptz IS NULL OR (a.first_seen_at,a.article_id)<($2,$3::bigint))
      GROUP BY a.first_seen_at, a.article_id
      ORDER BY a.first_seen_at DESC, a.article_id DESC LIMIT $4`,
    [scope.userId,before?.seen,before?.id,limit]);
    return {hasFollows:true,rows};
  });
}

// Recheck the small hydrated set against the current account, day, tag state and
// withdrawal state. Never hold a PostgreSQL connection during Manticore I/O.
export function currentMatches(pool: pg.Pool, scope: Scope, ids: string[]) {
  return transaction(pool, async tx => {
    await assertScope(tx,scope);
    const {rows} = await tx.query<Match>(`
      SELECT a.article_id::text id, a.input_hash hash,
        json_agg(json_build_object('tagId',a.tag_id,'name',leaf.name) ORDER BY a.tag_id) tags
      ${relations}
      JOIN system_tags leaf ON leaf.id=a.tag_id
      WHERE a.article_id=ANY($2::bigint[])
      GROUP BY a.article_id, a.input_hash`, [scope.userId,ids]);
    return new Map(rows.map(row => [row.id,row]));
  });
}
