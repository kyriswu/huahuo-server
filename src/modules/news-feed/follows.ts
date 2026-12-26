import type pg from 'pg';
import { activeSessionSql, assertScope, DomainError, transaction, type Scope } from '../identity/store.js';
import type { TagDisplay } from '../system-tags/contracts.js';
import { tagDisplay, type StoredDisplay } from '../system-tags/backgrounds.js';
import { shareDictionary } from '../system-tags/service.js';

// A topic can be followed before its first leaf exists. Disabled follows stay removable.
const paths = `FROM system_tags topic
  JOIN system_tags root ON root.id=topic.parent_id AND root.parent_id IS NULL`;
const available = 'topic.enabled AND root.enabled';

interface Named { id: string; name: string; display: TagDisplay }
interface Topic extends Named { available: boolean; followed: boolean; children: Named[] }
interface Category extends Named { children: Topic[] }

// Both tree reads return no rows for an invalid session and one null row for
// a valid session with an empty tree. Keep the user's follows in the same snapshot.
export async function newsTags(pool: pg.Pool, scope: Scope, publicBase: string) {
  const { rows } = await pool.query<{
    root_id: string; root_name: string; root_display: StoredDisplay;
    topic_id: string; topic_name: string; topic_display: StoredDisplay;
    id: string | null; name: string | null; display: StoredDisplay | null; available: boolean; followed: boolean;
  } | {root_id: null}>(`
    SELECT tree.* FROM (${activeSessionSql}) session
    LEFT JOIN (
      SELECT root.sort_order root_order, topic.sort_order topic_order,
        root.id root_id, root.name root_name, topic.id topic_id, topic.name topic_name,
      CASE WHEN root.enabled THEN root.display ELSE '{}'::jsonb END root_display,
      CASE WHEN root.enabled AND topic.enabled THEN topic.display ELSE '{}'::jsonb END topic_display,
      leaf.sort_order leaf_order, leaf.id, leaf.name, leaf.display, (${available}) available, f.tag_id IS NOT NULL followed
      ${paths}
      LEFT JOIN news_tag_follows f ON f.tag_id=topic.id AND f.user_id=$2
      LEFT JOIN system_tags leaf ON leaf.parent_id=topic.id AND leaf.enabled AND (${available})
      WHERE (${available}) OR f.tag_id IS NOT NULL
    ) tree ON true
    ORDER BY tree.root_order,tree.root_id,tree.topic_order,tree.topic_id,tree.leaf_order,tree.id`, [scope.sessionId,scope.userId]);
  if (!rows.length) throw new DomainError(401, 'AUTH_SESSION_EXPIRED');
  const items: Category[] = [];
  for (const row of rows) {
    if (row.root_id === null) continue;
    let root = items.at(-1);
    if (root?.id !== row.root_id) {
      root = {id:row.root_id, name:row.root_name, display:tagDisplay(row.root_id,row.root_display,publicBase), children:[]};
      items.push(root);
    }
    let topic = root.children.at(-1);
    if (topic?.id !== row.topic_id) {
      topic = {id:row.topic_id, name:row.topic_name, display:tagDisplay(row.topic_id,row.topic_display,publicBase),
        available:row.available, followed:row.followed, children:[]};
      root.children.push(topic);
    }
    if (row.id !== null && row.name !== null) {
      topic.children.push({id:row.id, name:row.name, display:tagDisplay(row.id,row.display ?? {},publicBase)});
    }
  }
  return {items};
}

export function setNewsFollow(pool: pg.Pool, scope: Scope, tagId: string, followed: boolean) {
  return transaction(pool, async tx => {
    await assertScope(tx, scope);
    if (followed) {
      await shareDictionary(tx);
      const valid = await tx.query(`SELECT 1 ${paths} WHERE topic.id=$1 AND ${available}`, [tagId]);
      if (!valid.rowCount) throw new DomainError(404, 'NEWS_TAG_NOT_AVAILABLE');
      await tx.query('INSERT INTO news_tag_follows(user_id,tag_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
        [scope.userId,tagId]);
    } else {
      await tx.query('DELETE FROM news_tag_follows WHERE user_id=$1 AND tag_id=$2', [scope.userId,tagId]);
    }
    return {tagId,followed};
  });
}

// One snapshot for both sections, including enabled categories without topics.
export async function newsDomains(pool: pg.Pool, scope: Scope, publicBase: string) {
  const {rows} = await pool.query<{
    root_id:string; root_name:string; root_display:StoredDisplay; root_enabled:boolean;
    id:string|null; name:string|null; display:StoredDisplay|null; available:boolean; followed:boolean;
  } | {root_id: null}>(`
    SELECT tree.* FROM (${activeSessionSql}) session
    LEFT JOIN (
      SELECT root.sort_order root_order, topic.sort_order topic_order,
        root.id root_id,root.name root_name,root.display root_display,root.enabled root_enabled,
      topic.id,topic.name,topic.display,(${available}) IS TRUE available,f.tag_id IS NOT NULL followed
      FROM system_tags root
      LEFT JOIN system_tags topic ON topic.parent_id=root.id
      LEFT JOIN news_tag_follows f ON f.tag_id=topic.id AND f.user_id=$2
      WHERE root.parent_id IS NULL AND (root.enabled OR f.tag_id IS NOT NULL)
    ) tree ON true
    ORDER BY tree.root_order,tree.root_id,tree.topic_order,tree.id`, [scope.sessionId,scope.userId]);
  if (!rows.length) throw new DomainError(401, 'AUTH_SESSION_EXPIRED');
  type Domain = Named & {available:boolean; followed:boolean};
  const myDomains:Domain[] = [];
  const recommendedDomains:(Named & {children:Domain[]})[] = [];
  for (const row of rows) {
    if (row.root_id === null) continue;
    if (row.root_enabled && recommendedDomains.at(-1)?.id!==row.root_id) {
      recommendedDomains.push({id:row.root_id,name:row.root_name,
        display:tagDisplay(row.root_id,row.root_display,publicBase),children:[]});
    }
    if (!row.id || row.name===null || (!row.available && !row.followed)) continue;
    const topic = {id:row.id,name:row.name,available:row.available,followed:row.followed,
      display:tagDisplay(row.id,row.available ? row.display ?? {} : {},publicBase)};
    if (row.followed) myDomains.push(topic);
    if (row.available) recommendedDomains.at(-1)!.children.push(topic);
  }
  return {myDomains,recommendedDomains};
}

export function newsDomain(pool: pg.Pool, scope: Scope, tagId: string, publicBase: string) {
  return transaction(pool, async tx => {
    await assertScope(tx,scope);
    const {rows:[topic]} = await tx.query<{name:string;display:StoredDisplay;followed:boolean}>(`
      SELECT topic.name, topic.display, f.tag_id IS NOT NULL followed
      ${paths}
      LEFT JOIN news_tag_follows f ON f.tag_id=topic.id AND f.user_id=$1
      WHERE topic.id=$2 AND ${available}`,[scope.userId,tagId]);
    if (!topic) throw new DomainError(404,'NEWS_TAG_NOT_AVAILABLE');
    return {id:tagId,name:topic.name,available:true,followed:topic.followed,
      display:tagDisplay(tagId,topic.display,publicBase)};
  });
}
