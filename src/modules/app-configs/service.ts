import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { assertAdminSession, type AdminScope } from '../admin/service.js';
import { DomainError, transaction } from '../identity/store.js';
import { configLabel, encodeConfigValue, type AppConfigItem, type JsonValue, type SaveConfigBody } from './model.js';

type Row = Omit<AppConfigItem, 'updatedAt'> & { updated_at: Date };
const columns = 'key, label, value, published, revision, updated_at';
function item({ updated_at, ...fields }: Row): AppConfigItem {
  return { ...fields, updatedAt: updated_at.toISOString() };
}

export class AppConfigs {
  constructor(private readonly pool: pg.Pool) {}

  async publicView() {
    const { rows } = await this.pool.query<{ key: string; value: JsonValue }>(
      'SELECT key, value FROM app_configs WHERE published ORDER BY key',
    );
    return Object.fromEntries(rows.map(({ key, value }) => [key, value]));
  }

  listAdmin(scope: AdminScope) {
    return transaction(this.pool, async tx => {
      await assertAdminSession(tx, scope);
      const { rows } = await tx.query<Row>(`SELECT ${columns} FROM app_configs ORDER BY key`);
      return { items: rows.map(item) };
    });
  }

  save(scope: AdminScope, key: string, input: SaveConfigBody, traceId: string) {
    return transaction(this.pool, async tx => {
      await assertAdminSession(tx, scope);
      const values = [key, configLabel(input.label), encodeConfigValue(input.value)];
      const creating = input.expectedRevision === 0;
      let row: Row | undefined;
      try {
        const result = creating
          ? await tx.query<Row>(`INSERT INTO app_configs (key, label, value, published) VALUES ($1,$2,$3::jsonb,true)
              ON CONFLICT (key) DO NOTHING RETURNING ${columns}`, values)
          : await tx.query<Row>(`UPDATE app_configs SET label=$2, value=$3::jsonb, published=true,
              revision=revision+1, updated_at=now() WHERE key=$1 AND revision=$4 RETURNING ${columns}`,
            [...values, input.expectedRevision]);
        row = result.rows[0];
      } catch (error) {
        // jsonb parsing also has a server-side nesting limit.
        if (error instanceof Error && 'code' in error && error.code === '54001') {
          throw new DomainError(400, 'APP_CONFIG_VALUE_INVALID');
        }
        throw error;
      }
      if (!row) throw new DomainError(409, 'APP_CONFIG_REVISION_CONFLICT');
      await tx.query(
        'INSERT INTO admin_audit_events (id, admin_id, action, target_id, reason, trace_id) VALUES ($1,$2,$3,$4,$5,$6)',
        [randomUUID(), scope.adminId, creating ? 'app_config.create' : 'app_config.update', key,
          JSON.stringify({ revision: row.revision }), traceId],
      );
      return item(row);
    });
  }
}
