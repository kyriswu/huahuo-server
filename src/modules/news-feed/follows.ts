import type pg from 'pg';
import { assertScope, DomainError, transaction, type Scope } from '../identity/store.js';
import { shareDictionary } from '../system-tags/service.js';

// Only a full, three-level path is selectable. Disabled follows stay removable.
const paths = `FROM system_tags leaf
  JOIN system_tags topic ON topic.id=leaf.parent_id
  JOIN system_tags root ON root.id=topic.parent_id AND root.parent_id IS NULL`;
const available = 'leaf.enabled AND topic.enabled AND root.enabled';

interface Named { id: string; name: string }
interface Leaf extends Named { available: boolean; followed: boolean }
interface Topic extends Named { children: Leaf[] }
interface Category extends Named { children: Topic[] }

export function newsTags(pool: pg.Pool, scope: Scope) {
  return transaction(pool, async tx => {
    await assertScope(tx, scope);
    const { rows } = await tx.query<Leaf & {root_id:string; root_name:string; topic_id:string; topic_name:string}>(`
      SELECT root.id root_id, root.name root_name, topic.id topic_id, topic.name topic_name,
        leaf.id, leaf.name, (${available}) available, f.tag_id IS NOT NULL followed
      ${paths}
      LEFT JOIN news_tag_follows f ON f.tag_id=leaf.id AND f.user_id=$1
      WHERE (${available}) OR f.tag_id IS NOT NULL
      ORDER BY root.sort_order,root.id,topic.sort_order,topic.id,leaf.sort_order,leaf.id`, [scope.userId]);
    const items: Category[] = [];
    for (const row of rows) {
      let root = items.at(-1);
      if (root?.id !== row.root_id) {
        root = {id:row.root_id, name:row.root_name, children:[]};
        items.push(root);
      }
      let topic = root.children.at(-1);
      if (topic?.id !== row.topic_id) {
        topic = {id:row.topic_id, name:row.topic_name, children:[]};
        root.children.push(topic);
      }
      topic.children.push({id:row.id, name:row.name, available:row.available, followed:row.followed});
    }
    return {items};
  });
}

export function setNewsFollow(pool: pg.Pool, scope: Scope, tagId: string, followed: boolean) {
  return transaction(pool, async tx => {
    await assertScope(tx, scope);
    if (followed) {
      await shareDictionary(tx);
      const valid = await tx.query(`SELECT 1 ${paths} WHERE leaf.id=$1 AND ${available}`, [tagId]);
      if (!valid.rowCount) throw new DomainError(404, 'NEWS_TAG_NOT_AVAILABLE');
      await tx.query('INSERT INTO news_tag_follows(user_id,tag_id) VALUES($1,$2) ON CONFLICT DO NOTHING',
        [scope.userId,tagId]);
    } else {
      await tx.query('DELETE FROM news_tag_follows WHERE user_id=$1 AND tag_id=$2', [scope.userId,tagId]);
    }
    return {tagId,followed};
  });
}
