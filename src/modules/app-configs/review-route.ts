import { Type, type Static } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { ErrorSchema, success } from '../../contracts/envelope.js';
import { DomainError } from '../../lib/domain-error.js';
import { Envelope, Strict } from '../identity/schemas.js';
import { isReviewVersionList, packageVersionPattern, reviewKey, reviewPlatforms } from '../runtime-settings/app-review.js';

const headers = Type.Object({
  clientplatform: Type.Union(reviewPlatforms.map(platform => Type.Literal(platform))),
  clientversion: Type.String({ pattern: packageVersionPattern, description: '安装包版本号，不含构建号。' }),
});

export function registerAppReviewRoute(app: FastifyInstance, pool: pg.Pool) {
  app.get<{ Headers: Static<typeof headers> }>('/app-review-status', {
    schema: {
      summary: '查询当前 App 版本的审核状态',
      description: '冷启动时免登录调用。平台和版本均命中审核列表时返回 false，其他版本返回 true。',
      headers,
      response: { 200: Envelope(Type.Object({ not_review_status: Type.Boolean() }, Strict)),
        400: ErrorSchema, 500: ErrorSchema, 503: ErrorSchema },
    },
  }, async req => {
    const { clientplatform, clientversion } = req.headers;
    const { rows: [row] } = await pool.query<{ versions: unknown }>(
      `SELECT COALESCE("values" -> $1::text, '[]'::jsonb) AS versions
       FROM runtime_configuration WHERE singleton=true`, [reviewKey(clientplatform)],
    );
    if (!row || !isReviewVersionList(row.versions)) throw new DomainError(503, 'CONFIGURATION_UNAVAILABLE');
    return success({ not_review_status: !row.versions.includes(clientversion) }, req.id);
  });
}
