import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { assertAdminSession, assertSuperadmin, type AdminScope } from '../admin/service.js';
import { DomainError, lock, transaction } from '../identity/store.js';
import { issue, normalize, pathsFor, planImport, tagPath, type ImportRow, type SystemTag } from './plan.js';

async function dictionary(tx: pg.PoolClient) {
  return (await tx.query<SystemTag>(
    `SELECT id, parent_id AS "parentId", name, code, description, sort_order AS "sortOrder", enabled
       FROM system_tags ORDER BY parent_id NULLS FIRST, sort_order, id`,
  )).rows;
}

type Plan = ReturnType<typeof planImport>;

function revision(existing: SystemTag[], rows: ImportRow[]) {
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

export class SystemTags {
  constructor(private readonly pool: pg.Pool) {}

  list(scope: AdminScope) {
    return transaction(this.pool, async tx => {
      await assertAdminSession(tx, scope);
      return {items: pathsFor(await dictionary(tx))};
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
        await lock(tx, 'system-tags:write');
        return run(tx, await dictionary(tx));
      });
    } catch (error) {
      if ((error as pg.DatabaseError)?.code === '23505') throw new DomainError(409, 'SYSTEM_TAG_CONFLICT');
      throw error;
    }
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
