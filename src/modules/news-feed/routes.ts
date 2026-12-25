import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { success } from '../../contracts/envelope.js';
import { idempotencyKey } from '../identity/routes.js';
import { readTrustedScope } from '../identity/trusted-scope.js';
import { DomainError } from '../identity/store.js';
import * as schema from './contracts.js';
import { newsTags, setNewsFollow } from './follows.js';
import type { NewsFeed } from './service.js';

const authenticated = {tags:['News'], security:[{bearerAuth:[]}]};

function account(req: FastifyRequest) {
  const scope = readTrustedScope(req.headers,req.id);
  idempotencyKey(req,'forbidden');
  if (req.body !== undefined) throw new DomainError(400,'NEWS_BODY_NOT_ALLOWED');
  return scope;
}

export function registerNewsFeed(app: FastifyInstance, pool: pg.Pool, feed: NewsFeed, publicBase: string) {
  app.get('/api/v1/news/tags', {
    schema:{...authenticated,summary:'获取三级资讯标签树和当前账号的关注状态',
      description:'各级 display.background.small 和 large 分别为小图和大图的长期公开地址，未配置或停用时为 null。',
      querystring:schema.empty,response:schema.responses(schema.tags)},
  }, async req => success(await newsTags(pool,account(req),publicBase),req.id));

  for (const method of ['PUT','DELETE'] as const) {
    app.route<{Params:{tagId:string}}>({
      method,url:'/api/v1/news/follows/:tagId',
      schema:{...authenticated,summary:method==='PUT' ? '关注三级资讯标签' : '取消关注三级资讯标签',
        description:'无请求体。重复执行保持相同状态，不接受幂等键。',
        params:schema.tagParams,querystring:schema.empty,response:schema.responses(schema.follow)},
      handler:async req => success(await setNewsFollow(pool,account(req),req.params.tagId.toLowerCase(),method==='PUT'),req.id),
    });
  }

  app.get<{Querystring:{limit?:number;cursor?:string}}>('/api/v1/news/feed', {
    schema:{...authenticated,summary:'拉取当前账号关注的资讯',
      description:'按北京时间今天和昨天的首次采集时间倒序，精确匹配三级标签。每页默认 20 条，上限 50 条。未读完时使用 nextCursor 继续，即使当前页为空。',
      querystring:schema.feedQuery,response:schema.responses(schema.feed)},
  }, async req => success(await feed.list(account(req),req.query.limit ?? 20,req.query.cursor),req.id));

  app.get<{Params:{articleId:string}}>('/api/v1/news/articles/:articleId', {
    schema:{...authenticated,summary:'读取当前推荐范围内的公开资讯正文',
      params:schema.articleParams,querystring:schema.empty,response:schema.responses(schema.article)},
  }, async req => success(await feed.article(account(req),req.params.articleId),req.id));
}
