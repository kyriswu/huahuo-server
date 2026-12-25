import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { assertAdminSession, assertSuperadmin, type AdminScope } from '../admin/service.js';
import { DomainError, lock, transaction } from '../identity/store.js';
import { issue, normalize, pathsFor, planImport, tagPath, type ImportRow, type SystemTag } from './plan.js';

// All writers of tags and their collection references must use this transaction lock.
const dictionaryKey = 'system-tags:write';
export const lockDictionary = (tx: pg.PoolClient) => lock(tx, dictionaryKey);
// Let different accounts follow concurrently while excluding tag deletion or disablement.
export const shareDictionary = (tx: pg.PoolClient) =>
  tx.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))', [dictionaryKey]);

export async function dictionary(tx: pg.PoolClient) {
  return (await tx.query<SystemTag>(
    `SELECT id, parent_id AS "parentId", name, code, description, sort_order AS "sortOrder", enabled
       FROM system_tags ORDER BY parent_id NULLS FIRST, sort_order, id`,
  )).rows;
}

type Plan = ReturnType<typeof planImport>;

function revision(existing: SystemTag[], rows: ImportRow[] = []) {
  return createHash('sha256').update(JSON.stringify([existing, rows.map(normalize)])).digest('hex');
}

async function insert(tx: pg.PoolClient, existing: SystemTag[], plan: Plan, scope: AdminScope, trace: string, action: string) {
  const parents = new Map(pathsFor(existing).filter(tag => tag.available && tag.path.length < 3)
    .map(tag => [JSON.stringify(tag.path), tag.id]));
  const records = plan.ordered.map(item => {
    const id = randomUUID();
    const path = tagPath(item);
    const parentId = path.length === 1 ? null : parents.get(JSON.stringify(path.slice(0, -1)));
    if (parentId === undefined) throw new DomainError(409, 'SYSTEM_TAG_PARENT_INVALID');
    if (path.length < 3) parents.set(JSON.stringify(path), id);
    return {id, parent_id: parentId, name: path.at(-1)!, code: item.code || 'tag_' + id.replaceAll('-', ''),
      description: item.description || null, sort_order: Number(item.sortOrder)};
  });
  if (records.length) {
    await tx.query(`INSERT INTO system_tags (id, parent_id, name, code, description, sort_order)
      SELECT id, parent_id, name, code, description, sort_order FROM jsonb_to_recordset($1::jsonb)
        AS x(id uuid, parent_id uuid, name text, code text, description text, sort_order integer)`, [JSON.stringify(records)]);
    await tx.query(`INSERT INTO admin_audit_events(id,admin_id,action,reason,trace_id) VALUES ($1,$2,$3,$4,$5)`,
      [randomUUID(), scope.adminId, action, JSON.stringify({ids: records.map(tag => tag.id), skipped: plan.preview.skipped}), trace]);
  }
  const {categories, topics, subtopics, skipped} = plan.preview;
  return {categories, topics, subtopics, skipped};
}

export interface ManualTag {
  parentId?: string;
  name: string;
  code?: string;
  description?: string;
  sortOrder?: number;
}

export interface TagChange {
  name: string;
  description: string;
  sortOrder: number;
  enabled: boolean;
}

export class SystemTags {
  constructor(private readonly pool: pg.Pool) {}

  list(scope: AdminScope) {
    return transaction(this.pool, async tx => {
      await assertAdminSession(tx, scope);
      const tags = await dictionary(tx);
      return {items: pathsFor(tags), revision: revision(tags)};
    });
  }

  preview(scope: AdminScope, rows: ImportRow[]) {
    return transaction(this.pool, async tx => {
      await assertSuperadmin(tx, scope);
      const existing = await dictionary(tx);
      return {...planImport(existing, rows).preview, revision: revision(existing, rows)};
    });
  }

  private async write<T>(scope: AdminScope, run: (tx: pg.PoolClient, tags: SystemTag[]) => Promise<T>) {
    try {
      return await transaction(this.pool, async tx => {
        await assertSuperadmin(tx, scope);
        await lockDictionary(tx);
        return run(tx, await dictionary(tx));
      });
    } catch (error) {
      if ((error as pg.DatabaseError)?.code === '23505') throw new DomainError(409, 'SYSTEM_TAG_CONFLICT');
      throw error;
    }
  }

  change(scope: AdminScope, id: string, expected: string, input: TagChange | null, trace: string) {
    return this.write(scope, async (tx, tags) => {
      if (revision(tags) !== expected) throw new DomainError(409, 'SYSTEM_TAG_STALE');
      const before = tags.find(tag => tag.id === id);
      if (!before) throw new DomainError(404, 'SYSTEM_TAG_NOT_FOUND');
      let after: SystemTag | null = null;
      if (input) {
        const row = normalize({row: 1, category: input.name, description: input.description, sortOrder: String(input.sortOrder)});
        if (issue(row)) throw new DomainError(400, 'SYSTEM_TAG_INVALID');
        after = {...before, name: row.category, description: row.description || null, sortOrder: input.sortOrder, enabled: input.enabled};
        if (JSON.stringify(before) === JSON.stringify(after)) return {changed: false};
        await tx.query(`UPDATE system_tags SET name=$2, description=$3, sort_order=$4, enabled=$5, updated_at=now()
          WHERE id=$1`, [id, after.name, after.description, after.sortOrder, after.enabled]);
        // Invalidate the collection projection in the same transaction. Changes
        // to unrelated tags, descriptions and sort order do not affect discovery.
        if (before.enabled!==after.enabled || before.name!==after.name) {
          await tx.query(`UPDATE collection_config SET updated_at=clock_timestamp()
            WHERE singleton AND EXISTS (
              SELECT 1 FROM collection_topics t JOIN system_tags p ON p.id=t.tag_id
              WHERE p.id=$1 OR (p.parent_id=$1 AND $2)
            )`,[id,before.enabled!==after.enabled]);
        }
      } else {
        if (tags.some(tag => tag.parentId === id)) throw new DomainError(409, 'SYSTEM_TAG_HAS_CHILDREN');
        if ((await tx.query(`SELECT 1 WHERE EXISTS (SELECT 1 FROM collection_topics WHERE tag_id=$1)
          OR EXISTS (SELECT 1 FROM news_article_tags WHERE tag_id=$1)
          OR EXISTS (SELECT 1 FROM news_tag_follows WHERE tag_id=$1)`, [id])).rowCount) {
          throw new DomainError(409, 'SYSTEM_TAG_IN_USE');
        }
        await tx.query('DELETE FROM system_tags WHERE id=$1', [id]);
      }
      const action = !after ? 'delete' : after.enabled === before.enabled ? 'update' : after.enabled ? 'enable' : 'disable';
      await tx.query(`INSERT INTO admin_audit_events(id,admin_id,action,target_id,reason,trace_id)
        VALUES ($1,$2,$3,$4,$5,$6)`, [randomUUID(), scope.adminId, 'system_tag.' + action, id, JSON.stringify({before, after}), trace]);
      return {changed: true};
    });
  }

  create(scope: AdminScope, input: ManualTag, trace: string) {
    return this.write(scope, async (tx, existing) => {
      const parent = pathsFor(existing).find(tag => tag.id === input.parentId && tag.path.length < 3 && tag.available);
      if (input.parentId && !parent) throw new DomainError(409, 'SYSTEM_TAG_PARENT_INVALID');
      const [category, topic, subtopic] = [...(parent?.path ?? []), input.name];
      const row = {row: 1, category: category!, topic, subtopic, code: input.code,
        description: input.description, sortOrder: input.sortOrder?.toString()};
      if (!input.name.trim() || issue(normalize(row))) throw new DomainError(400, 'SYSTEM_TAG_INVALID');
      const plan = planImport(existing, [row]);
      if (plan.preview.errors || plan.preview.skipped) throw new DomainError(409, 'SYSTEM_TAG_CONFLICT');
      return insert(tx, existing, plan, scope, trace, 'system_tag.create');
    });
  }

  import(scope: AdminScope, rows: ImportRow[], expected: string, trace: string) {
    return this.write(scope, async (tx, existing) => {
      if (revision(existing, rows) !== expected) throw new DomainError(409, 'SYSTEM_TAG_PREVIEW_STALE');
      const plan = planImport(existing, rows);
      if (plan.preview.errors) throw new DomainError(400, 'SYSTEM_TAG_IMPORT_INVALID');
      return insert(tx, existing, plan, scope, trace, 'system_tag.import');
    });
  }
}
