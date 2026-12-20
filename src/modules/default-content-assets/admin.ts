import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { AssetKindSchema } from '../../contracts/asset-kind.js';
import { success } from '../../contracts/envelope.js';
import { inputImages } from '../../lib/markdown-images.js';
import { digest } from '../../lib/crypto.js';
import { rasterImageFormat, rasterImageMime } from '../../lib/raster-image.js';
import type { AdminRouteGuard } from '../admin/routes.js';
import { assertAdminSession, type AdminScope } from '../admin/service.js';
import { contentAssetSourceUrl } from '../content-assets/source-url.js';
import { Id, Strict } from '../identity/schemas.js';
import { DomainError, transaction } from '../identity/store.js';
import { defaultAssetMarkdownMaxChars, defaultAssetMediaMaxBytes, type DefaultAssetInput, type DefaultAssetTemplate } from './model.js';

interface TemplateRow {
  id: string;
  title: string;
  asset_kind: DefaultAssetTemplate['assetKind'];
  content_markdown: string;
  source_url: string | null;
  enabled: boolean;
  file_id: string | null;
  file_name: string | null;
  mime_type: string | null;
  size_bytes: number | null;
  version_id: string;
  updated_at: Date;
}

const fieldsSql = 'v.title,v.asset_kind,v.content_markdown,v.source_url,v.enabled,v.file_id,f.file_name,f.mime_type,f.size_bytes,v.id AS version_id';
const columns = `t.id,${fieldsSql},v.created_at AS updated_at`;
const from = `FROM default_content_assets t JOIN default_content_asset_versions v ON v.id=t.current_version_id
  AND v.default_content_asset_id=t.id LEFT JOIN default_content_asset_files f ON f.id=v.file_id`;
function dto(row: TemplateRow): DefaultAssetTemplate {
  return {
    id: row.id, title: row.title, assetKind: row.asset_kind, contentMarkdown: row.content_markdown,
    sourceUrl: row.source_url, enabled: row.enabled, versionId: row.version_id, updatedAt: row.updated_at.toISOString(),
    media: row.file_name && row.asset_kind !== 'file' ? { fileName: row.file_name, mimeType: row.mime_type!, sizeBytes: row.size_bytes! } : null,
  };
}

function invalidText(value: string) {
  return value.includes('\0') || /\p{Surrogate}/u.test(value);
}

function validate(input: DefaultAssetInput) {
  const title = input.title.trim();
  const markdown = input.contentMarkdown;
  if (!title || invalidText(title) || invalidText(markdown)) throw new DomainError(400, 'DEFAULT_ASSET_CONTENT_INVALID');
  // A default asset cannot reference a different account's owned image IDs.
  try {
    if (inputImages(markdown).length) throw new Error('INLINE_IMAGE');
  } catch {
    throw new DomainError(400, 'DEFAULT_ASSET_INLINE_IMAGE_UNSUPPORTED');
  }
  if (['creative', 'file'].includes(input.assetKind) && !markdown.trim()) throw new DomainError(400, 'DEFAULT_ASSET_CONTENT_INVALID');
  const sourceUrl = contentAssetSourceUrl(input.sourceUrl?.trim());
  if (input.assetKind === 'link' ? !sourceUrl : input.sourceUrl?.trim()) throw new DomainError(400, 'DEFAULT_ASSET_URL_INVALID');
  const media = input.media;
  if (!media) return { title, markdown, sourceUrl, media: undefined };
  if (!['image', 'audio'].includes(input.assetKind) || !media.fileName.trim() || /[\\/\p{Cc}\p{Surrogate}]/u.test(media.fileName)) {
    throw new DomainError(400, 'DEFAULT_ASSET_MEDIA_INVALID');
  }
  const bytes = Buffer.from(media.base64, 'base64');
  if (!bytes.length || bytes.length > defaultAssetMediaMaxBytes || bytes.toString('base64') !== media.base64) {
    throw new DomainError(400, 'DEFAULT_ASSET_MEDIA_INVALID');
  }
  const mime = media.mimeType.toLowerCase();
  const image = rasterImageFormat(bytes);
  if (input.assetKind === 'image' ? !image || rasterImageMime[image] !== mime : !/^audio\/[a-z0-9.+-]+$/u.test(mime)) {
    throw new DomainError(400, 'DEFAULT_ASSET_MEDIA_INVALID');
  }
  return { title, markdown, sourceUrl, media: { fileName: media.fileName, mimeType: mime, bytes } };
}

async function saveOriginal(tx: pg.PoolClient, fileName: string, mimeType: string, bytes: Buffer) {
  const id = randomUUID();
  await tx.query('INSERT INTO default_content_asset_files(id,file_name,mime_type,file_bytes) VALUES($1,$2,$3,$4)',
    [id, fileName, mimeType, bytes]);
  return id;
}

async function audit(tx: pg.PoolClient, scope: AdminScope, action: string, id: string, traceId: string) {
  await tx.query('INSERT INTO admin_audit_events(id,admin_id,action,target_id,trace_id) VALUES($1,$2,$3,$4,$5)',
    [randomUUID(), scope.adminId, action, id, traceId]);
}

export class DefaultAssetAdmin {
  constructor(private readonly pool: pg.Pool) {}

  list(scope: AdminScope) {
    return transaction(this.pool, async tx => {
      await assertAdminSession(tx, scope);
      const { rows } = await tx.query<TemplateRow>(`SELECT ${columns} ${from} ORDER BY t.created_at,t.id`);
      return { items: rows.map(dto) };
    });
  }

  versions(scope: AdminScope, id: string) {
    return transaction(this.pool, async tx => {
      await assertAdminSession(tx, scope);
      if (!(await tx.query('SELECT 1 FROM default_content_assets WHERE id=$1', [id])).rowCount) {
        throw new DomainError(404, 'DEFAULT_ASSET_NOT_FOUND');
      }
      const { rows } = await tx.query<TemplateRow>(`SELECT v.default_content_asset_id AS id,${fieldsSql},v.created_at AS updated_at
        FROM default_content_asset_versions v LEFT JOIN default_content_asset_files f ON f.id=v.file_id
        WHERE v.default_content_asset_id=$1 ORDER BY v.created_at DESC,v.id`, [id]);
      return { items: rows.map(dto) };
    });
  }

  save(scope: AdminScope, input: DefaultAssetInput, traceId: string, id?: string, versionId?: string) {
    const prepared = validate(input);
    return transaction(this.pool, async tx => {
      await assertAdminSession(tx, scope);
      const current = id ? (await tx.query<TemplateRow>(`SELECT ${columns} ${from} WHERE t.id=$1 FOR UPDATE OF t`, [id])).rows[0] : undefined;
      if (id && (!current || current.version_id !== versionId)) throw new DomainError(409, 'DEFAULT_ASSET_REVISION_CONFLICT');
      const keepMedia = !prepared.media && input.assetKind === current?.asset_kind && current.file_id !== null;
      if (['audio', 'image'].includes(input.assetKind) && !prepared.media && !keepMedia) throw new DomainError(400, 'DEFAULT_ASSET_MEDIA_REQUIRED');
      let fileId: string | null = null;
      if (input.assetKind === 'file') {
        if (current?.asset_kind === 'file' && current.title === prepared.title && current.content_markdown === prepared.markdown) {
          fileId = current.file_id;
        } else {
          const name = [...prepared.title.replace(/[\\/\p{Cc}]/gu, '_').replace(/\.md$/iu, '')].slice(0, 116).join('') + '.md';
          fileId = await saveOriginal(tx, name, 'text/markdown', Buffer.from(prepared.markdown, 'utf8'));
        }
      } else if (prepared.media) {
        fileId = await saveOriginal(tx, prepared.media.fileName, prepared.media.mimeType, prepared.media.bytes);
      } else if (keepMedia) {
        fileId = current!.file_id;
      }
      if (current && current.title === prepared.title && current.asset_kind === input.assetKind &&
          current.content_markdown === prepared.markdown && current.source_url === (prepared.sourceUrl ?? null) &&
          current.enabled === input.enabled && current.file_id === fileId) return dto(current);
      const assetId = id ?? randomUUID(), newVersionId = randomUUID();
      await tx.query(`INSERT INTO default_content_asset_versions(id,default_content_asset_id,title,asset_kind,content_markdown,content_sha256,source_url,enabled,file_id)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`, [newVersionId, assetId, prepared.title, input.assetKind, prepared.markdown,
        digest(prepared.markdown), prepared.sourceUrl ?? null, input.enabled, fileId]);
      if (id) await tx.query('UPDATE default_content_assets SET current_version_id=$2,updated_at=now() WHERE id=$1', [assetId,newVersionId]);
      else await tx.query('INSERT INTO default_content_assets(id,current_version_id) VALUES($1,$2)', [assetId,newVersionId]);
      const { rows: [saved] } = await tx.query<TemplateRow>(`SELECT ${columns} ${from} WHERE t.id=$1`, [assetId]);
      await audit(tx, scope, id ? 'default_content_asset.update' : 'default_content_asset.create', assetId, traceId);
      return dto(saved!);
    });
  }
}

const fields = {
  title: Type.String({ minLength: 1, maxLength: 240 }),
  assetKind: AssetKindSchema,
  contentMarkdown: Type.String({ maxLength: defaultAssetMarkdownMaxChars }),
  sourceUrl: Type.Optional(Type.String({ maxLength: 2048 })),
  enabled: Type.Boolean(),
  media: Type.Optional(Type.Object({
    fileName: Type.String({ minLength: 1, maxLength: 120 }),
    mimeType: Type.String({ minLength: 1, maxLength: 128 }),
    base64: Type.String({ maxLength: 4 * Math.ceil(defaultAssetMediaMaxBytes / 3) }),
  }, Strict)),
};
const create = Type.Object(fields, Strict);
const update = Type.Object({ ...fields, versionId: Id }, Strict);
const params = Type.Object({ id: Id }, Strict);
const path = '/admin/api/v1/default-content-assets';

export function registerDefaultAssetAdminRoutes(app: FastifyInstance, service: DefaultAssetAdmin, guard: AdminRouteGuard) {
  const write = { onRequest: [guard.auth, guard.csrf], bodyLimit: 16 * 1024 * 1024 };
  app.get(path, { onRequest: guard.auth }, async req => success(await service.list(guard.scope(req)), req.id));
  app.get<{ Params: { id: string } }>(path + '/:id/versions', { onRequest: guard.auth, schema: { params } },
    async req => success(await service.versions(guard.scope(req), req.params.id), req.id));
  app.post<{ Body: Static<typeof create> }>(path, { ...write, schema: { body: create } },
    async req => success(await service.save(guard.scope(req), req.body, req.id), req.id));
  app.put<{ Params: { id: string }; Body: Static<typeof update> }>(path + '/:id', { ...write, schema: { params, body: update } },
    async req => success(await service.save(guard.scope(req), req.body, req.id, req.params.id, req.body.versionId), req.id));
}
