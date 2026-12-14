import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { assertAdminSession, type AdminScope } from '../admin/service.js';
import { assertScope, DomainError, transaction, type Scope } from '../identity/store.js';
import { AliyunOssStorageAdapter, type AliyunOssConfig } from '../../integrations/object-storage/aliyun-oss.js';
import { BannerImages } from './images.js';
import { validateBanner, type BannerRow, type BannerSaveInput } from './model.js';

const adminFields = 'id, img_url, title, type, url, sort_order AS "sortOrder", enabled, revision';

export class HomeBanners {
  private readonly images?: BannerImages;
  constructor(private readonly pool: pg.Pool, oss?: AliyunOssConfig) {
    if (oss) this.images = new BannerImages(new AliyunOssStorageAdapter({ ...oss, timeoutMs: Math.min(oss.timeoutMs, 10000) }));
  }

  async listPublished(scope: Scope) {
    const rows = await transaction(this.pool, async tx => {
      await assertScope(tx, scope);
      const { rows } = await tx.query<Pick<BannerRow, 'id' | 'img_url' | 'title' | 'type' | 'url'>>(
        'SELECT id, img_url, title, type, url FROM home_banners WHERE enabled ORDER BY sort_order, id',
      );
      return rows;
    });
    return { items: await Promise.all(rows.map(async ({ id, ...item }) => ({
      ...item, img_url: await this.images?.previewUrl(id, item.img_url) ?? item.img_url,
    }))) };
  }

  async listAdmin(scope: AdminScope) {
    const rows = await transaction(this.pool, async tx => {
      await assertAdminSession(tx, scope);
      return (await tx.query<BannerRow>(`SELECT ${adminFields} FROM home_banners WHERE deleted_at IS NULL ORDER BY sort_order, id`)).rows;
    });
    return { items: await Promise.all(rows.map(async item => ({
      ...item, previewUrl: await this.images?.previewUrl(item.id, item.img_url),
    }))) };
  }

  save(scope: AdminScope, id: string, input: BannerSaveInput, traceId: string) {
    return transaction(this.pool, async tx => {
      await assertAdminSession(tx, scope);
      const upload = 'imageBase64' in input ? this.images?.prepare(id, input.imageBase64) : undefined;
      const imageUrl = 'img_url' in input ? input.img_url : upload?.url;
      if (imageUrl === undefined) throw new DomainError(503, 'HOME_BANNER_OSS_UNAVAILABLE');
      validateBanner({ ...input, img_url: imageUrl });
      const values = [id, imageUrl, input.title.trim(), input.type, input.url, input.sortOrder, input.enabled];
      const creating = input.revision === 0;
      const { rows: [item] } = creating
        ? await tx.query<BannerRow>(`INSERT INTO home_banners (id, img_url, title, type, url, sort_order, enabled)
            VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (id) DO NOTHING RETURNING ${adminFields}`, values)
        : await tx.query<BannerRow>(`UPDATE home_banners SET img_url=$2, title=$3, type=$4, url=$5,
            sort_order=$6, enabled=$7, revision=revision+1 WHERE id=$1 AND revision=$8 AND deleted_at IS NULL RETURNING ${adminFields}`,
          [...values, input.revision]);
      if (!item) throw new DomainError(409, 'HOME_BANNER_REVISION_CONFLICT');
      await tx.query(
        `INSERT INTO admin_audit_events (id, admin_id, action, target_id, reason, trace_id) VALUES ($1,$2,$3,$4,$5,$6)`,
        [randomUUID(), scope.adminId, creating ? 'home_banner.create' : 'home_banner.update', id,
          JSON.stringify({ revision: item.revision, enabled: item.enabled, sortOrder: item.sortOrder }), traceId],
      );
      // Publish the row only after OSS accepts the bytes. A stale revision never uploads.
      await upload?.upload();
      return item;
    });
  }

  remove(scope: AdminScope, id: string, expectedRevision: number, traceId: string) {
    return transaction(this.pool, async tx => {
      await assertAdminSession(tx, scope);
      const { rows: [item] } = await tx.query<{ revision: number }>(`
        UPDATE home_banners SET enabled=false, deleted_at=now(), revision=revision+1
        WHERE id=$1 AND revision=$2 AND deleted_at IS NULL RETURNING revision`, [id, expectedRevision]);
      if (!item) throw new DomainError(409, 'HOME_BANNER_REVISION_CONFLICT');
      await tx.query(
        `INSERT INTO admin_audit_events (id, admin_id, action, target_id, reason, trace_id) VALUES ($1,$2,$3,$4,$5,$6)`,
        [randomUUID(), scope.adminId, 'home_banner.delete', id, JSON.stringify({ revision: item.revision }), traceId],
      );
      return { deleted: true as const };
    });
  }
}
