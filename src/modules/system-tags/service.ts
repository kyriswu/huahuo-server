import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { assertAdminSession, assertSuperadmin, type AdminScope } from '../admin/service.js';
import type { ManualTag, BackgroundInput } from './contracts.js';
import { type TagBackgrounds, withDisplay, tagDisplay, type BackgroundPatch, type StoredDisplay } from './backgrounds.js';
import { afterCommit, DomainError, lock, transaction } from '../identity/store.js';
import { issue, normalize, pathsFor, planImport, tagPath, type ImportRow, type SystemTag } from './plan.js';

// All writers of tags and their collection references must use this transaction lock.
const dictionaryKey = 'system-tags:write';
export const lockDictionary = (tx: pg.PoolClient) => lock(tx, dictionaryKey);
// Let different accounts follow concurrently while excluding tag deletion or disablement.
export const shareDictionary = (tx: pg.PoolClient) =>
  tx.query('SELECT pg_advisory_xact_lock_shared(hashtextextended($1, 0))', [dictionaryKey]);

type StoredTag = SystemTag & {display: StoredDisplay};
async function readTags(tx: pg.PoolClient, admin: true): Promise<StoredTag[]>;
async function readTags(tx: pg.PoolClient, admin: false): Promise<SystemTag[]>;
async function readTags(tx: pg.PoolClient, admin: boolean) {
  return (await tx.query<SystemTag>(
    `SELECT id, parent_id AS "parentId", name, code, description, sort_order AS "sortOrder", enabled${admin ? ', display' : ''}
       FROM system_tags ORDER BY parent_id NULLS FIRST, sort_order, id`,
  )).rows;
}
export const dictionary = (tx: pg.PoolClient) => readTags(tx, false);

type Plan = ReturnType<typeof planImport>;

function revision(existing: SystemTag[], rows: ImportRow[] = []) {
  return createHash('sha256').update(JSON.stringify([existing, rows.map(normalize)])).digest('hex');
}

async function insert(tx: pg.PoolClient, existing: StoredTag[], plan: Plan, scope: AdminScope, trace: string, action: string,
  manual?: {id: string; display: StoredDisplay}) {
  const parents = new Map(pathsFor(existing).filter(tag => tag.available && tag.path.length < 3)
    .map(tag => [JSON.stringify(tag.path), tag.id]));
  const colors = new Map(existing.map(tag => [tag.id, tag.display.fontColor]));
  const records = plan.ordered.map(item => {
    const id = manual?.id ?? randomUUID();
    const path = tagPath(item);
    const parentId = path.length === 1 ? null : parents.get(JSON.stringify(path.slice(0, -1)));
    if (parentId === undefined) throw new DomainError(409, 'SYSTEM_TAG_PARENT_INVALID');
    if (path.length < 3) parents.set(JSON.stringify(path), id);
    const display = {...manual?.display};
    const inherited = parentId && colors.get(parentId);
    if (!display.fontColor && inherited) display.fontColor = inherited;
    colors.set(id, display.fontColor);
    return {id, display, parent_id: parentId, name: path.at(-1)!, code: item.code || 'tag_' + id.replaceAll('-', ''),
      description: item.description || null, sort_order: Number(item.sortOrder)};
  });
  if (records.length) {
    await tx.query(`INSERT INTO system_tags (id, parent_id, name, code, description, sort_order, display)
      SELECT id, parent_id, name, code, description, sort_order, display FROM jsonb_to_recordset($1::jsonb)
        AS x(id uuid, parent_id uuid, name text, code text, description text, sort_order integer, display jsonb)`, [JSON.stringify(records)]);
    await tx.query(`INSERT INTO admin_audit_events(id,admin_id,action,reason,trace_id) VALUES ($1,$2,$3,$4,$5)`,
      [randomUUID(), scope.adminId, action, JSON.stringify({ids: records.map(tag => tag.id), skipped: plan.preview.skipped}), trace]);
  }
  const {categories, topics, subtopics, skipped} = plan.preview;
  return {categories, topics, subtopics, skipped};
}

export interface TagChange {
  featured?: boolean;
  fontColor?: string | null;
  background?: BackgroundInput;
  name: string;
  description: string;
  sortOrder: number;
  enabled: boolean;
}

export class SystemTags {
  constructor(private readonly pool: pg.Pool, readonly files: TagBackgrounds) {}

  list(scope: AdminScope) {
    return transaction(this.pool, async tx => {
      await assertAdminSession(tx, scope);
      const tags = await readTags(tx, true);
      const items = pathsFor(tags).map(tag => ({...tag, display: tagDisplay(tag.id, tag.display, null)}));
      return {items, revision: revision(tags)};
    });
  }

  preview(scope: AdminScope, rows: ImportRow[]) {
    return transaction(this.pool, async tx => {
      await assertSuperadmin(tx, scope);
      const existing = await readTags(tx, true);
      return {...planImport(existing, rows).preview, revision: revision(existing, rows)};
    });
  }

  private async write<T>(scope: AdminScope,
    run: (tx: pg.PoolClient, tags: StoredTag[], patch: BackgroundPatch) => Promise<T>,
    id?: string, background?: BackgroundInput, expected?: string) {
    const patch: BackgroundPatch = {};
    try {
      if (id && background) {
        if (background.small || background.large || background.icon) {
          await transaction(this.pool, async tx => {
            await assertSuperadmin(tx, scope);
            if (expected && revision(await readTags(tx, true)) !== expected) throw new DomainError(409, 'SYSTEM_TAG_STALE');
          });
        }
        await this.files.upload(id, background, patch);
      }
      return await transaction(this.pool, async tx => {
        await assertSuperadmin(tx, scope);
        await lockDictionary(tx);
        const result = await run(tx, await readTags(tx, true), patch);
        afterCommit(tx, () => this.files.invalidate());
        return result;
      });
    } catch (error) {
      if (id && (patch.small || patch.large || patch.icon)) {
        // COMMIT may have succeeded despite a network failure. Wait for the
        // writer and verify its outcome before discarding unreferenced keys.
        await transaction(this.pool, async tx => {
          await shareDictionary(tx);
          const {rows: [row]} = await tx.query<{display: StoredDisplay}>('SELECT display FROM system_tags WHERE id=$1', [id]);
          afterCommit(tx, () => this.files.discard(id, withDisplay({}, patch), row?.display ?? {}));
        }).catch(() => undefined);
      }
      if ((error as pg.DatabaseError)?.code === '23505') throw new DomainError(409, 'SYSTEM_TAG_CONFLICT');
      throw error;
    }
  }

  change(scope: AdminScope, id: string, expected: string, input: TagChange | null, trace: string) {
    return this.write(scope, async (tx, tags, patch) => {
      if (revision(tags) !== expected) throw new DomainError(409, 'SYSTEM_TAG_STALE');
      const before = tags.find(tag => tag.id === id);
      if (!before) throw new DomainError(404, 'SYSTEM_TAG_NOT_FOUND');
      let colorUpdates = 0;
      let after: StoredTag | null = null;
      if (input) {
        const row = normalize({row: 1, category: input.name, description: input.description, sortOrder: String(input.sortOrder)});
        if (issue(row)) throw new DomainError(400, 'SYSTEM_TAG_INVALID');
        after = {...before, display: withDisplay(before.display, patch, input), name: row.category, description: row.description || null, sortOrder: input.sortOrder, enabled: input.enabled};
        if (JSON.stringify(before) === JSON.stringify(after)) return {changed: false};
        await tx.query(`UPDATE system_tags SET name=$2, description=$3, sort_order=$4, enabled=$5, display=$6::jsonb, updated_at=now()
          WHERE id=$1`, [id, after.name, after.description, after.sortOrder, after.enabled, JSON.stringify(after.display)]);
        if (before.display.fontColor !== after.display.fontColor) {
          // A tag tree has at most three levels. Include disabled descendants too.
          const updated = await tx.query(`UPDATE system_tags SET
            display = CASE WHEN $2::text IS NULL THEN display - 'fontColor'
                           ELSE jsonb_set(display, '{fontColor}', to_jsonb($2::text)) END,
            updated_at = now()
            WHERE (parent_id = $1 OR parent_id IN (SELECT id FROM system_tags WHERE parent_id = $1))
              AND display->>'fontColor' IS DISTINCT FROM $2::text`, [id, after.display.fontColor ?? null]);
          colorUpdates = updated.rowCount ?? 0;
        }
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
        VALUES ($1,$2,$3,$4,$5,$6)`, [randomUUID(), scope.adminId, 'system_tag.' + action, id, JSON.stringify({before, after, colorUpdates}), trace]);
      afterCommit(tx, () => this.files.discard(id, before.display, after?.display ?? {}));
      return {changed: true};
    }, id, input?.background, expected);
  }

  create(scope: AdminScope, input: ManualTag, trace: string) {
    const id = randomUUID();
    return this.write(scope, async (tx, existing, patch) => {
      const parent = pathsFor(existing).find(tag => tag.id === input.parentId && tag.path.length < 3 && tag.available);
      if (input.parentId && !parent) throw new DomainError(409, 'SYSTEM_TAG_PARENT_INVALID');
      const [category, topic, subtopic] = [...(parent?.path ?? []), input.name];
      const row = {row: 1, category: category!, topic, subtopic, code: input.code,
        description: input.description, sortOrder: input.sortOrder?.toString()};
      if (!input.name.trim() || issue(normalize(row))) throw new DomainError(400, 'SYSTEM_TAG_INVALID');
      const plan = planImport(existing, [row]);
      if (plan.preview.errors || plan.preview.skipped) throw new DomainError(409, 'SYSTEM_TAG_CONFLICT');
      return insert(tx, existing, plan, scope, trace, 'system_tag.create', {id, display: withDisplay({}, patch, input)});
    }, id, input.background);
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
