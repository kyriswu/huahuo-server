import type pg from 'pg';
import { assertScope, transaction, type Scope } from '../identity/store.js';

export interface Position { seen: string; id: string }
export interface Match {
  id: string;
  hash: string;
  asset_id: string | null;
  asset_state: 'active' | 'deleted' | null;
  tags: {tagId:string; name:string}[];
}

// Keep the timestamp at PostgreSQL precision: a discovery batch can share one instant.
// first_seen_at is immutable, including after re-fetch, ASR, retagging or withdrawal.
const relations = (topicId?:string) => `
  FROM news_feed_candidates a
  JOIN system_tags leaf ON leaf.id=a.tag_id
  ${topicId === undefined
    ? 'JOIN news_tag_follows f ON f.tag_id=leaf.parent_id AND f.user_id=$1'
    : 'AND leaf.parent_id=$1'}`;

export function candidates(pool: pg.Pool, scope: Scope, limit: number, before?: Position, topicId?:string) {
  return transaction(pool, async tx => {
    await assertScope(tx,scope);
    if (topicId===undefined) {
      const follows = await tx.query('SELECT 1 FROM news_tag_follows WHERE user_id=$1 LIMIT 1',[scope.userId]);
      if (!follows.rowCount) return {hasFollows:false, rows:[]};
    }
    const {rows} = await tx.query<Position>(`
      SELECT a.article_id::text id, to_char(a.first_seen_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') seen
      ${relations(topicId)}
      WHERE ($2::timestamptz IS NULL OR (a.first_seen_at,a.article_id)<($2,$3::bigint))
      GROUP BY a.first_seen_at, a.article_id
      ORDER BY a.first_seen_at DESC, a.article_id DESC LIMIT $4`,
    [topicId ?? scope.userId,before?.seen,before?.id,limit]);
    return {hasFollows:topicId===undefined,rows};
  });
}

// Recheck the small hydrated set against the current account, day, tag state and
// withdrawal state. Never hold a PostgreSQL connection during Manticore I/O.
export function currentMatches(pool: pg.Pool, scope: Scope, ids: string[], topicId?:string) {
  return transaction(pool, async tx => {
    await assertScope(tx,scope);
    const {rows} = await tx.query<Match>(`
      WITH matched AS (
        SELECT DISTINCT a.article_id, a.input_hash, leaf.parent_id AS tag_id
        ${relations(topicId)}
        WHERE a.article_id=ANY($2::bigint[])
      )
      SELECT m.article_id::text id, m.input_hash hash, asset.content_asset_id asset_id, asset.state asset_state,
        json_agg(json_build_object('tagId',topic.id,'name',topic.name) ORDER BY topic.sort_order,topic.id) tags
      FROM matched m JOIN system_tags topic ON topic.id=m.tag_id
      LEFT JOIN content_assets asset ON asset.user_id=$3 AND asset.news_article_id=m.article_id
      GROUP BY m.article_id, m.input_hash, asset.content_asset_id, asset.state`, [topicId ?? scope.userId,ids,scope.userId]);
    return new Map(rows.map(row => [row.id,row]));
  });
}
