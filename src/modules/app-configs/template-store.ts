import { isHomeModule, type HomeModules } from './home-modules.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type pg from 'pg';
import type { AliyunOssStorageAdapter } from '../../integrations/object-storage/aliyun-oss.js';
import { assertAdminSession, type AdminScope } from '../admin/service.js';
import { activeSessionSql, assertScope, DomainError, transaction, type Scope } from '../identity/store.js';
import { isAppConfigKey } from './constraints.js';
import { groupCount, publishedRandomFields, sampleConfig, type RandomFields } from './random-fields.js';
import { configFileLimit } from './file-limits.js';
import { ConfigUploads, type UploadInput } from './uploads.js';
import { configObjectKey, configFilesPath, configObjectNamePattern, configOssUrl, prepareConfigFile } from './files.js';
import { PUBLIC_API_PREFIX } from '../../http/public-api.js';
import { configLabel, encodeConfigValue, type JsonValue } from './model.js';
import {
  definitionError,
  fieldError,
  type ConfigRecord,
  type ConfigTemplate,
  type Definition,
  type TemplateBinding,
  type TemplateField,
} from './template.js';

export async function audit(
  tx: pg.PoolClient,
  scope: AdminScope,
  action: string,
  key: string,
  revision: number,
  traceId: string
) {
  await tx.query(
    'INSERT INTO admin_audit_events (id, admin_id, action, target_id, reason, trace_id) VALUES ($1,$2,$3,$4,$5,$6)',
    [randomUUID(), scope.adminId, action, key, JSON.stringify({ revision }), traceId]
  );
}

type SaveTemplate = Pick<ConfigTemplate, 'name' | 'definition' | 'revision'>;
type RecordUpdate = { revision: number; templateRevision?: number; rows: ConfigRecord[] };
const templateUsage = `
  (SELECT count(*)::int FROM app_configs c WHERE c.template_id=t.id) AS uses,
  EXISTS (SELECT 1 FROM app_configs c JOIN app_config_items i ON i.config_key=c.key
          WHERE c.template_id=t.id) AS "hasRecords"`;

function fieldShape(field: TemplateField, grouped: boolean) {
  return {
    key: field.key,
    component: field.component,
    required: !!field.required,
    hidden: !!field.hidden,
    options: grouped ? undefined : field.options?.map((option) => option.value),
    min: field.min,
    max: field.max,
    precision: field.precision,
    maxLength: field.maxLength,
    protocol: field.protocol,
    allowExternalUrl: field.allowExternalUrl,
    accept: field.accept,
    maxSizeMB: field.component === 'file' || field.component === 'image' ? undefined : field.maxSizeMB,
  };
}

function checkBoundDefinition(previous: Definition, next: Definition, hasRecords: boolean) {
  const boundary = previous.fields.length;
  if (
    previous.mode !== next.mode ||
    previous.sortable !== next.sortable ||
    previous.publishable !== next.publishable ||
    previous.fields.some((field, i) => next.fields[i] && configFileLimit(next.fields[i]) < configFileLimit(field)) ||
    previous.fields.some((field, i) => {
      const other = next.fields[i];
      if (!other) return true;
      // Group changes are staged in the template until the configuration is saved again.
      const grouped = !!(field.groups || other.groups);
      return !isDeepStrictEqual(fieldShape(field, grouped), fieldShape(other, grouped));
    })
  ) {
    throw new DomainError(409, 'APP_CONFIG_TEMPLATE_IN_USE');
  }
  if (hasRecords && next.fields.slice(boundary).some((field) => field.required)) {
    throw new DomainError(409, 'APP_CONFIG_TEMPLATE_REQUIRED_FIELD');
  }
}

const fileName = new RegExp(configObjectNamePattern);
function managedFile(key: string, url: JsonValue) {
  if (typeof url !== 'string') return;
  const path = URL.parse(url)?.pathname;
  const name = path?.split('/').at(-1);
  if (name && fileName.test(name) && path === PUBLIC_API_PREFIX + configFilesPath + '/' + key + '/' + name) return name;
}
function conflict(): never {
  throw new DomainError(409, 'APP_CONFIG_REVISION_CONFLICT');
}
function invalid(): never {
  throw new DomainError(400, 'APP_CONFIG_VALUE_INVALID');
}
function checkKey(key: string) {
  if (!isAppConfigKey(key)) throw new DomainError(400, 'APP_CONFIG_KEY_INVALID');
}
// Adapt the editor to newer template rules without changing any published snapshot.
function adaptRandomInputs(d: Definition, rows: ConfigRecord[]) {
  for (const field of d.fields) {
    if (field.component !== 'random') continue;
    for (const { data } of rows) {
      const value = data[field.key];
      if (value === undefined || !fieldError(field, value)) continue;
      if (!field.groups) {
        data[field.key] = field.defaultValue ?? 1;
        continue;
      }
      const overrides: Record<string, number> = {};
      for (const group of field.groups) {
        const count = groupCount(group, value);
        if (count !== group.count && count <= group.values.length) overrides[group.id] = count;
      }
      data[field.key] = overrides;
    }
  }
}

function project(d: Definition, rows: ConfigRecord[]): JsonValue {
  // Size-check the largest possible response, so saving never depends on a lucky draw.
  const longest = new Map<string, string[][]>();
  const bySize = (values: string[]) => values.map(value => ({ value, bytes: Buffer.byteLength(JSON.stringify(value)) }))
    .sort((a, b) => b.bytes - a.bytes).map(o => o.value);
  for (const field of d.fields) {
    if (field.component !== 'random' || field.hidden) continue;
    longest.set(field.key, field.groups?.map(g => bySize(g.values)) ?? [bySize(field.options!.map(o => o.value))]);
  }
  // Stop large list expansions early, before serializing an oversized snapshot.
  let randomBytes = 0;
  const values = rows
    .filter((row) => row.enabled)
    .map(({ data }) => {
      function projectField(field: TemplateField) {
        const value = data[field.key];
        if (field.component !== 'random' || value === undefined) return value;
        const choices = longest.get(field.key)!;
        const sample = field.groups
          ? field.groups.flatMap((g, i) => choices[i]!.slice(0, groupCount(g, value)))
          : choices[0]!.slice(0, Number(value));
        randomBytes += Buffer.byteLength(JSON.stringify(sample));
        if (randomBytes > 1024 * 1024) throw new DomainError(413, 'APP_CONFIG_VALUE_TOO_LARGE');
        return sample;
      }
      if (d.mode === 'scalar') return projectField(d.fields[0]!) ?? null;
      return Object.fromEntries(
        d.fields.filter((f) => !f.hidden && Object.hasOwn(data, f.key)).map((f) => [f.key, projectField(f)!])
      );
    });
  return d.mode === 'list' ? values : (values[0] ?? null);
}

export class TemplateStore {
  readonly uploads: ConfigUploads;

  constructor(
    private readonly pool: pg.Pool,
    private readonly oss: AliyunOssStorageAdapter | undefined,
    private readonly base: string,
    secret?: string,
    private readonly homeModules?: HomeModules
  ) {
    this.uploads = new ConfigUploads(oss, base, secret);
  }

  startUpload(scope: AdminScope, key: string, input: UploadInput) {
    checkKey(key);
    return transaction(this.pool, async (tx) => {
      await assertAdminSession(tx, scope);
      const { rows: [config] } = await tx.query<{ revision: number; templateRevision: number; definition: Definition }>(
        `SELECT c.revision, t.revision AS "templateRevision", t.definition
         FROM app_configs c JOIN app_config_templates t ON t.id=c.template_id
         WHERE c.key=$1 AND c.deleted_at IS NULL`,
        [key]
      );
      if (!config) throw new DomainError(404, 'APP_CONFIG_NOT_FOUND');
      if (config.revision !== input.revision) conflict();
      if (config.templateRevision !== input.templateRevision) throw new DomainError(409, 'APP_CONFIG_TEMPLATE_CHANGED');
      const field = config.definition.fields.find((f) => f.key === input.fieldKey);
      if (!field) invalid();
      return this.uploads.start(scope, key, input, field);
    });
  }

  list(scope: AdminScope) {
    return transaction(this.pool, async (tx) => {
      await assertAdminSession(tx, scope);
      const { rows } =
        await tx.query<ConfigTemplate>(`SELECT t.id,t.code,t.name,t.definition,t.revision,${templateUsage}
        FROM app_config_templates t ORDER BY t.updated_at DESC,t.id`);
      return rows;
    });
  }

  save(scope: AdminScope, code: string, input: SaveTemplate, trace: string) {
    checkKey(code);
    const name = configLabel(input.name);
    if (!name || definitionError(input.definition)) invalid();
    const definition = encodeConfigValue(input.definition as unknown as JsonValue);
    return transaction(this.pool, async (tx) => {
      await assertAdminSession(tx, scope);
      const existing = (
        await tx.query<Pick<ConfigTemplate, 'id' | 'definition' | 'revision'>>(
          'SELECT id,definition,revision FROM app_config_templates WHERE code=$1 FOR UPDATE',
          [code]
        )
      ).rows[0];
      if ((existing?.revision ?? 0) !== input.revision) conflict();
      if (existing) {
        // Read usage after locking the template. Record writers hold a shared lock on the same row.
        const {
          rows: [usage],
        } = await tx.query<Pick<ConfigTemplate, 'uses' | 'hasRecords'>>(
          `SELECT ${templateUsage} FROM app_config_templates t WHERE t.id=$1`,
          [existing.id]
        );
        if (usage?.uses) checkBoundDefinition(existing.definition, input.definition, usage.hasRecords);
      }
      const result = existing
        ? await tx.query(
            'UPDATE app_config_templates SET name=$2,definition=$3,revision=revision+1,updated_at=now() WHERE code=$1 RETURNING id',
            [code, name, definition]
          )
        : await tx.query(
            'INSERT INTO app_config_templates (id,code,name,definition) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING id',
            [randomUUID(), code, name, definition]
          );
      if (!result.rowCount) conflict();
      await audit(tx, scope, 'app_config_template.save', code, input.revision + 1, trace);
      return { id: result.rows[0].id as string };
    });
  }

  remove(scope: AdminScope, code: string, revision: number, trace: string) {
    return transaction(this.pool, async (tx) => {
      await assertAdminSession(tx, scope);
      const t = (
        await tx.query('SELECT id FROM app_config_templates WHERE code=$1 AND revision=$2 FOR UPDATE', [code, revision])
      ).rows[0];
      if (!t) conflict();
      if ((await tx.query('SELECT 1 FROM app_configs WHERE template_id=$1 LIMIT 1', [t.id])).rowCount) {
        throw new DomainError(409, 'APP_CONFIG_TEMPLATE_IN_USE');
      }
      await tx.query('DELETE FROM app_config_templates WHERE id=$1', [t.id]);
      await audit(tx, scope, 'app_config_template.delete', code, revision, trace);
      return { deleted: true };
    });
  }

  bind(
    scope: AdminScope,
    key: string,
    input: TemplateBinding & { label: string; templateRevision: number; expectedRevision?: number },
    trace: string
  ) {
    checkKey(key);
    const name = configLabel(input.label);
    if (!name) invalid();
    return transaction(this.pool, async (tx) => {
      await assertAdminSession(tx, scope);
      const template = await tx.query<{ definition: Definition }>(
        'SELECT definition FROM app_config_templates WHERE id=$1 AND revision=$2 FOR SHARE',
        [input.templateId, input.templateRevision]
      );
      const definition = template.rows[0]?.definition;
      if (!definition) conflict();
      if (input.expectedRevision !== undefined) {
        const revision = await this.bindExisting(tx, key, name, input, input.expectedRevision, definition);
        await audit(tx, scope, 'app_config.bind', key, revision, trace);
        this.homeModules?.invalidateAfterCommit(tx, key);
        return { revision };
      }
      const row = (
        await tx.query(
          `INSERT INTO app_configs(key,label,template_id,access_scope,value,published)
        VALUES ($1,$2,$3,$4,'null',false) ON CONFLICT (key) DO UPDATE SET
        label=EXCLUDED.label,template_id=EXCLUDED.template_id,access_scope=EXCLUDED.access_scope,
        deleted_at=NULL,random_fields=NULL,revision=app_configs.revision+1,updated_at=now()
        WHERE app_configs.deleted_at IS NOT NULL RETURNING revision`,
          [key, name, input.templateId, input.accessScope]
        )
      ).rows[0];
      if (!row) conflict();
      await audit(tx, scope, 'app_config.create', key, row.revision, trace);
      this.homeModules?.invalidateAfterCommit(tx, key);
      return { revision: row.revision as number };
    });
  }

  private async bindExisting(
    tx: pg.PoolClient,
    key: string,
    label: string,
    binding: TemplateBinding,
    expectedRevision: number,
    definition: Definition
  ) {
    // Keep the snapshot untouched. Only the original value from the locked row may be imported.
    const existing = (
      await tx.query<{ value: JsonValue; published: boolean }>(
        `SELECT value,published FROM app_configs
       WHERE key=$1 AND revision=$2 AND access_scope=$3 AND template_id IS NULL AND deleted_at IS NULL
       FOR UPDATE`,
        [key, expectedRevision, binding.accessScope]
      )
    ).rows[0];
    if (!existing) conflict();
    const field = definition.fields[0]!;
    const storedName = (field.component === 'file' || field.component === 'image') && managedFile(key, existing.value);
    const extension = storedName ? (storedName.split('.')[1] ?? '') : '';
    const compatible = storedName
      ? (field.component !== 'image' || ['jpg', 'png', 'webp'].includes(extension)) &&
        (!field.accept?.length || field.accept.includes(extension))
      : !fieldError(field, existing.value);
    if (field.component === 'random' || definition.mode !== 'scalar' || (!existing.published && !definition.publishable) || !compatible) {
      throw new DomainError(400, 'APP_CONFIG_TEMPLATE_INCOMPATIBLE');
    }
    await tx.query(
      `INSERT INTO app_config_items (id,config_key,data,enabled,sort_order)
       SELECT $1,key,jsonb_build_object($2::text,value),published,0 FROM app_configs WHERE key=$3`,
      [randomUUID(), field.key, key]
    );
    await tx.query('UPDATE app_configs SET label=$2,template_id=$3,revision=revision+1,updated_at=now() WHERE key=$1', [
      key,
      label,
      binding.templateId,
    ]);
    return expectedRevision + 1;
  }

  async readAuthenticated(scope: Scope, key: string) {
    checkKey(key);
    if (this.homeModules && !scope.chatExecution && isHomeModule(key)) {
      await assertScope(this.pool, scope);
      return this.homeModules.read(key, 'authenticated');
    }
    if (scope.chatExecution) return transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      const { rows: [row] } = await tx.query<{ value: JsonValue; random_fields: RandomFields | null }>(
        "SELECT value,random_fields FROM app_configs WHERE key=$1 AND published AND access_scope='authenticated'", [key]);
      if (!row) throw new DomainError(404, 'APP_CONFIG_NOT_FOUND');
      return { [key]: sampleConfig(row.value, row.random_fields) };
    });
    const {rows: [row]} = await this.pool.query<{key: string | null; value: JsonValue; random_fields: RandomFields | null}>(
      `SELECT c.key,c.value,c.random_fields FROM (${activeSessionSql}) session
       LEFT JOIN app_configs c ON c.key=$3 AND c.published AND c.access_scope='authenticated'`,
      [scope.sessionId, scope.userId, key]);
    if (!row) throw new DomainError(401, 'AUTH_SESSION_EXPIRED');
    if (!row.key) throw new DomainError(404, 'APP_CONFIG_NOT_FOUND');
    return { [key]: sampleConfig(row.value, row.random_fields) };
  }

  records(scope: AdminScope, key: string, trace: string, update?: RecordUpdate) {
    checkKey(key);
    return transaction(this.pool, async (tx) => {
      await assertAdminSession(tx, scope);
      const config = (
        await tx.query<{
          revision: number;
          published: boolean;
          value: JsonValue;
          randomFields: RandomFields | null;
          definition: Definition;
          templateRevision: number;
        }>(
          `SELECT c.revision,c.published,c.value,c.random_fields AS "randomFields",t.definition,t.revision AS "templateRevision"
           FROM app_configs c JOIN app_config_templates t ON t.id=c.template_id
           WHERE c.key=$1 AND c.deleted_at IS NULL FOR UPDATE OF c FOR SHARE OF t`,
          [key]
        )
      ).rows[0];
      if (!config) throw new DomainError(404, 'APP_CONFIG_NOT_FOUND');
      const { definition } = config;
      const previous = (
        await tx.query<ConfigRecord>(
          'SELECT id,data,enabled FROM app_config_items WHERE config_key=$1 ORDER BY sort_order,id',
          [key]
        )
      ).rows;
      if (update) {
        if (config.revision !== update.revision) conflict();
        if (update.templateRevision !== undefined && config.templateRevision !== update.templateRevision) {
          throw new DomainError(409, 'APP_CONFIG_TEMPLATE_CHANGED');
        }
        Object.assign(config, await this.replace(tx, scope, key, config, previous, update.rows));
        config.revision++;
        await audit(tx, scope, 'app_config.update', key, config.revision, trace);
        this.homeModules?.invalidateAfterCommit(tx, key);
      }
      const rows = update?.rows ?? previous;
      if (!update) adaptRandomInputs(definition, rows);
      for (const row of rows) {
        const previews: Record<string, string> = {};
        const ossUrls: Record<string, string> = {};
        for (const field of definition.fields) {
          if (field.component !== 'image' && field.component !== 'file') continue;
          const name = managedFile(key, row.data[field.key] ?? null);
          if (!name || !this.oss) continue;
          const objectKey = configObjectKey(key, name);
          ossUrls[field.key] = configOssUrl(this.oss, objectKey);
          // Only unpublished images need an admin-only preview. Published images use the stable file route.
          if (field.component === 'image' && (!row.enabled || field.hidden || !config.published)) {
            previews[field.key] = await this.oss.signUrl(objectKey, 3600);
          }
        }
        row.previews = previews;
        row.ossUrls = ossUrls;
      }
      return {
        rows,
        definition,
        templateRevision: config.templateRevision,
        revision: config.revision,
        published: config.published,
        value: sampleConfig(config.value, config.randomFields),
        randomFields: config.randomFields,
        pendingRandomChanges: !update && !isDeepStrictEqual(config.randomFields, publishedRandomFields(definition, rows)),
      };
    });
  }

  private async replace(
    tx: pg.PoolClient, scope: AdminScope, key: string,
    config: { definition: Definition; revision: number; templateRevision: number },
    previous: ConfigRecord[], rows: ConfigRecord[]
  ) {
    const { definition: d, revision, templateRevision } = config;
    if ((d.mode !== 'list' && rows.length > 1) || new Set(rows.map((r) => r.id)).size !== rows.length) invalid();
    const byId = new Map(previous.map((r) => [r.id, r]));
    if (d.mode === 'list' && !d.sortable) {
      const remaining = new Set(rows.map((r) => r.id));
      const original = previous.filter((r) => remaining.has(r.id));
      if (original.some((r, i) => r.id !== rows[i]?.id)) invalid();
    }
    const uploads: ReturnType<typeof prepareConfigFile>[] = [];
    for (const row of rows) {
      if ((!d.publishable && !row.enabled) || Object.keys(row.data).some((k) => !d.fields.some((f) => f.key === k)))
        invalid();
      for (const field of d.fields) {
        const value = row.data[field.key];
        if (field.component === 'file' || field.component === 'image') {
          if (value && typeof value === 'object' && !Array.isArray(value)) {
            const { filename, fileBase64, uploadTicket } = value;
            const target = { rowId: row.id, fieldKey: field.key, revision, templateRevision };
            const file = uploadTicket !== undefined
              ? this.uploads.prepare(scope, key, target, uploadTicket)
              : typeof filename === 'string' && typeof fileBase64 === 'string'
                ? prepareConfigFile(this.oss, this.base, key, field, filename, fileBase64)
                : invalid();
            row.data[field.key] = file.url;
            uploads.push(file);
            continue;
          }
          if (typeof value === 'string' && value && value === byId.get(row.id)?.data[field.key]) continue;
          if (typeof value === 'string' && managedFile(key, value)) invalid();
        }
        if (fieldError(field, value)) invalid();
      }
    }
    const value = project(d, rows);
    const snapshot = encodeConfigValue(value);
    if (Buffer.byteLength(snapshot) > 1024 * 1024) throw new DomainError(413, 'APP_CONFIG_VALUE_TOO_LARGE');
    await tx.query('DELETE FROM app_config_items WHERE config_key=$1 AND NOT (id=ANY($2::uuid[]))', [
      key,
      rows.map((r) => r.id),
    ]);
    const items = rows.map(({ id, data, enabled }, sort_order) => ({ id, data, enabled, sort_order }));
    const result = await tx.query(
      `INSERT INTO app_config_items (config_key,id,data,enabled,sort_order)
      SELECT $1,id,data,enabled,sort_order FROM jsonb_to_recordset($2::jsonb)
        AS items(id uuid,data jsonb,enabled boolean,sort_order integer)
      ON CONFLICT (id) DO UPDATE SET data=EXCLUDED.data,
        enabled=EXCLUDED.enabled,sort_order=EXCLUDED.sort_order,updated_at=now()
      WHERE app_config_items.config_key=EXCLUDED.config_key`,
      [key, encodeConfigValue(items)]
    );
    if (result.rowCount !== rows.length) conflict();
    const published = d.mode === 'list' || rows.some((r) => r.enabled);
    const rules = publishedRandomFields(d, rows);
    await tx.query('UPDATE app_configs SET value=$2,published=$3,random_fields=$4,revision=revision+1,updated_at=now() WHERE key=$1', [
      key,
      snapshot,
      published,
      rules && encodeConfigValue(rules),
    ]);
    for (const file of uploads) await file.upload();
    return { published, value, randomFields: rules };
  }
}
