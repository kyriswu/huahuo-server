import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import { AliyunOssStorageAdapter } from '../../integrations/object-storage/aliyun-oss.js';
import { assertAdminSession, type AdminScope } from '../admin/service.js';
import { DomainError, transaction } from '../identity/store.js';
import { audit, TemplateStore } from './template-store.js';
import { configObjectKey, referencesConfigFile } from './files.js';
import type { AppConfigItem, JsonValue } from './model.js';

type Row = Omit<AppConfigItem, 'updatedAt'> & { updated_at: Date; template_id: string | null; access_scope: 'public' | 'authenticated' };
const columns = 'key, label, value, published, revision, updated_at, template_id, access_scope';
function item({ updated_at, template_id, access_scope, ...fields }: Row): AppConfigItem {
  return { ...fields, ...(template_id && { templateId: template_id, accessScope: access_scope }), updatedAt: updated_at.toISOString() };
}

export class AppConfigs {
  readonly templates: TemplateStore;
  private readonly oss?: AliyunOssStorageAdapter;

  constructor(private readonly pool: pg.Pool, config: Pick<AppConfig, 'storageAliyunOss' | 'appPublicBaseUrl' | 'adminSessionSecret'>) {
    if (config.storageAliyunOss) this.oss = new AliyunOssStorageAdapter(config.storageAliyunOss);
    this.templates = new TemplateStore(pool, this.oss, config.appPublicBaseUrl, config.adminSessionSecret);
  }

  async publicView(keys?: readonly string[]) {
    const { rows } = await this.pool.query<{ key: string; value: JsonValue }>(
      `SELECT key, value FROM app_configs WHERE published AND access_scope='public'
       ${keys ? 'AND key=ANY($1::text[])' : ''} ORDER BY key`, keys ? [keys] : [],
    );
    return Object.fromEntries(rows.map(({ key, value }) => [key, value]));
  }

  async publicByKey(key: string) {
    const { rows } = await this.pool.query<{ value: JsonValue }>(
      "SELECT value FROM app_configs WHERE key=$1 AND published AND access_scope='public'", [key],
    );
    const current = rows[0];
    if (!current) throw new DomainError(404, 'APP_CONFIG_NOT_FOUND');
    return { [key]: current.value };
  }

  async fileLocation(key: string, name: string) {
    // File access follows the published snapshot. Reading the configuration still requires its own scope.
    const { rows: [current] } = await this.pool.query<{ value: JsonValue }>(
      'SELECT value FROM app_configs WHERE key=$1 AND published AND deleted_at IS NULL', [key],
    );
    if (!current || !referencesConfigFile(current.value, key, name)) {
      throw new DomainError(404, 'APP_CONFIG_FILE_NOT_FOUND');
    }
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

  remove(scope: AdminScope, key: string, expectedRevision: number, traceId: string) {
    return transaction(this.pool, async tx => {
      await assertAdminSession(tx, scope);
      const { rows: [deleted] } = await tx.query<{ revision: number }>(`
        UPDATE app_configs SET template_id=NULL, access_scope='public', label=NULL, value='null'::jsonb, published=false, deleted_at=now(),
          revision=revision+1, updated_at=now()
        WHERE key=$1 AND revision=$2 AND deleted_at IS NULL RETURNING revision`, [key, expectedRevision]);
      if (!deleted) throw new DomainError(409, 'APP_CONFIG_REVISION_CONFLICT');
      await tx.query('DELETE FROM app_config_items WHERE config_key=$1', [key]);
      await audit(tx, scope, 'app_config.delete', key, deleted.revision, traceId);
      return { deleted: true };
    });
  }
}
