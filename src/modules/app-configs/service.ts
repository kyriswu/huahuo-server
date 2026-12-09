import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import { AliyunOssStorageAdapter } from '../../integrations/object-storage/aliyun-oss.js';
import { assertAdminSession, type AdminScope } from '../admin/service.js';
import { DomainError, transaction } from '../identity/store.js';
import { configFileUrl, configObjectKey, prepareConfigFile } from './files.js';
import { configLabel, encodeConfigValue, type AppConfigItem, type JsonValue, type SaveConfigBody, type SaveConfigFileBody } from './model.js';

type Row = Omit<AppConfigItem, 'updatedAt'> & { updated_at: Date };
const columns = 'key, label, value, published, revision, updated_at';
function item({ updated_at, ...fields }: Row): AppConfigItem {
  return { ...fields, updatedAt: updated_at.toISOString() };
}

async function audit(tx: pg.PoolClient, scope: AdminScope, action: string, key: string, revision: number, traceId: string) {
  await tx.query(
    'INSERT INTO admin_audit_events (id, admin_id, action, target_id, reason, trace_id) VALUES ($1,$2,$3,$4,$5,$6)',
    [randomUUID(), scope.adminId, action, key, JSON.stringify({ revision }), traceId],
  );
}

export class AppConfigs {
  private readonly oss?: AliyunOssStorageAdapter;

  constructor(private readonly pool: pg.Pool, private readonly config: Pick<AppConfig, 'storageAliyunOss' | 'appPublicBaseUrl'>) {
    if (config.storageAliyunOss) this.oss = new AliyunOssStorageAdapter(config.storageAliyunOss);
  }

  async publicView() {
    const { rows } = await this.pool.query<{ key: string; value: JsonValue }>(
      'SELECT key, value FROM app_configs WHERE published ORDER BY key',
    );
    return Object.fromEntries(rows.map(({ key, value }) => [key, value]));
  }

  async fileLocation(key: string, name: string) {
    const url = configFileUrl(this.config.appPublicBaseUrl, key, name);
    const { rows } = await this.pool.query(
      'SELECT 1 FROM app_configs WHERE key=$1 AND published AND value=to_jsonb($2::text)', [key, url],
    );
    if (!rows.length) throw new DomainError(404, 'APP_CONFIG_FILE_NOT_FOUND');
    if (!this.oss) throw new DomainError(503, 'APP_CONFIG_OSS_UNAVAILABLE');
    return this.oss.signUrl(configObjectKey(key, name), 300);
  }

  listAdmin(scope: AdminScope) {
    return transaction(this.pool, async tx => {
      await assertAdminSession(tx, scope);
      const { rows } = await tx.query<Row>(`SELECT ${columns} FROM app_configs WHERE deleted_at IS NULL ORDER BY key`);
      return { items: rows.map(item) };
    });
  }

  save(scope: AdminScope, key: string, input: SaveConfigBody, traceId: string) {
    return this.write(scope, key, input, traceId);
  }

  saveFile(scope: AdminScope, key: string, input: SaveConfigFileBody, traceId: string) {
    const file = prepareConfigFile(this.oss, this.config.appPublicBaseUrl, key, input.filename, input.fileBase64);
    return this.write(scope, key, { label: input.label, value: file.url, expectedRevision: input.expectedRevision }, traceId, file.upload);
  }

  private write(scope: AdminScope, key: string, input: SaveConfigBody, traceId: string, upload?: () => Promise<void>) {
    return transaction(this.pool, async tx => {
      await assertAdminSession(tx, scope);
      const values = [key, configLabel(input.label), encodeConfigValue(input.value)];
      const creating = input.expectedRevision === 0;
      let row: Row | undefined;
      try {
        const result = creating
          ? await tx.query<Row>(`INSERT INTO app_configs (key, label, value, published) VALUES ($1,$2,$3::jsonb,true)
              ON CONFLICT (key) DO UPDATE SET label=EXCLUDED.label, value=EXCLUDED.value, published=true,
                deleted_at=NULL, revision=app_configs.revision+1, updated_at=now()
              WHERE app_configs.deleted_at IS NOT NULL RETURNING ${columns}`, values)
          : await tx.query<Row>(`UPDATE app_configs SET label=$2, value=$3::jsonb, published=true,
              revision=revision+1, updated_at=now() WHERE key=$1 AND revision=$4 AND deleted_at IS NULL RETURNING ${columns}`,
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
      await audit(tx, scope, creating ? 'app_config.create' : 'app_config.update', key, row.revision, traceId);
      // Only the request that owns the revision uploads. A failed OSS write rolls back the config and audit.
      await upload?.();
      return item(row);
    });
  }

  remove(scope: AdminScope, key: string, expectedRevision: number, traceId: string) {
    return transaction(this.pool, async tx => {
      await assertAdminSession(tx, scope);
      const { rows: [deleted] } = await tx.query<{ revision: number }>(`
        UPDATE app_configs SET label=NULL, value='null'::jsonb, published=false, deleted_at=now(),
          revision=revision+1, updated_at=now()
        WHERE key=$1 AND revision=$2 AND deleted_at IS NULL RETURNING revision`, [key, expectedRevision]);
      if (!deleted) throw new DomainError(409, 'APP_CONFIG_REVISION_CONFLICT');
      await audit(tx, scope, 'app_config.delete', key, deleted.revision, traceId);
      return { deleted: true };
    });
  }
}
