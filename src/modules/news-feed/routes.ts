import type { FastifyInstance, FastifyRequest } from 'fastify';
import type pg from 'pg';
import { success } from '../../contracts/envelope.js';
import { idempotencyKey } from '../identity/routes.js';
import { readTrustedScope } from '../identity/trusted-scope.js';
import { DomainError } from '../identity/store.js';
import * as schema from './contracts.js';
import { newsDomain, newsDomains, newsTags, setNewsFollow } from './follows.js';
import type { NewsFeed } from './service.js';

const authenticated = {tags:['News'], security:[{bearerAuth:[]}]};

function account(req: FastifyRequest) {
  const scope = readTrustedScope(req.headers,req.id);
  idempotencyKey(req,'forbidden');
  if (req.body !== undefined) throw new DomainError(400,'NEWS_BODY_NOT_ALLOWED');
  return scope;
}

export function registerNewsFeed(app: FastifyInstance, pool: pg.Pool, feed: NewsFeed, publicBase: string) {
  app.get('/api/v1/news/domains', {
    schema:{...authenticated,summary:'获取我的领域和推荐领域',
      description:'myDomains 为已关注的二级主题。recommendedDomains 为全部启用的一级分类及其启用的二级主题，含已关注项。各级均带大小背景图。',
      querystring:schema.empty,response:schema.responses(schema.domains)},
  }, async req => success(await newsDomains(pool,account(req),publicBase),req.id));

  app.get<{Params:{tagId:string};Querystring:{limit?:number;cursor?:string}}>(
    '/api/v1/news/domains/:tagId/articles', {
      schema:{...authenticated,summary:'分页读取二级领域资讯',
        description:'登录即可查看，无需关注。聚合二级主题下所有有效三级标签，按北京时间今天和昨天首次采集时间倒序去重。游标绑定账号和主题。',
        params:schema.tagParams,querystring:schema.feedQuery,response:schema.responses(schema.domainFeed)},
    }, async req => {
      const scope = account(req);
      const domain = await newsDomain(pool,scope,req.params.tagId.toLowerCase(),publicBase);
      const {items,hasMore,nextCursor} = await feed.list(scope,req.query.limit ?? 20,req.query.cursor,domain.id);
      return success({domain,items,hasMore,nextCursor},req.id);
    });

  app.get<{Params:{tagId:string;articleId:string}}>('/api/v1/news/domains/:tagId/articles/:articleId', {
    schema:{...authenticated,summary:'读取二级领域资讯正文',
      description:'登录即可查看，无需关注。仅允许读取当前二级领域两日窗口内仍可见的文章。',
      params:schema.domainArticleParams,querystring:schema.empty,response:schema.responses(schema.article)},
  }, async req => success(await feed.article(account(req),req.params.articleId,req.params.tagId.toLowerCase()),req.id));

  app.get('/api/v1/news/tags', {
    schema:{...authenticated,summary:'获取资讯标签树和当前账号的二级主题关注状态',
      description:'二级主题返回 available 和 followed。三级标签仅展示启用项，不单独关注。各级 display.background.small 和 large 分别为小图和大图的长期公开地址，未配置或停用时为 null。',
      querystring:schema.empty,response:schema.responses(schema.tags)},
  }, async req => success(await newsTags(pool,account(req),publicBase),req.id));

  for (const method of ['PUT','DELETE'] as const) {
    app.route<{Params:{tagId:string}}>({
      method,url:'/api/v1/news/follows/:tagId',
      schema:{...authenticated,summary:method==='PUT' ? '关注二级资讯主题' : '取消关注二级资讯主题',
        description:'tagId 取标签树的二级主题 ID。无请求体。重复执行保持相同状态，不接受幂等键。',
        params:schema.tagParams,querystring:schema.empty,response:schema.responses(schema.follow)},
      handler:async req => success(await setNewsFollow(pool,account(req),req.params.tagId.toLowerCase(),method==='PUT'),req.id),
    });
  }

  app.get<{Querystring:{limit?:number;cursor?:string}}>('/api/v1/news/feed', {
    schema:{...authenticated,summary:'拉取当前账号关注的资讯',
      description:'按北京时间今天和昨天的首次采集时间倒序，动态匹配已关注二级主题下的有效三级标签。每篇文章只返回一次，matchedTags 为去重后的命中二级主题。每页默认 20 条，上限 50 条。未读完时使用 nextCursor 继续，即使当前页为空。',
      querystring:schema.feedQuery,response:schema.responses(schema.feed)},
  }, async req => success(await feed.list(account(req),req.query.limit ?? 20,req.query.cursor),req.id));

  app.get<{Params:{articleId:string}}>('/api/v1/news/articles/:articleId', {
    schema:{...authenticated,summary:'读取当前推荐范围内的公开资讯正文',
      description:'按推荐流规则重新匹配当前关注，matchedTags 为去重后的命中二级主题。',
      params:schema.articleParams,querystring:schema.empty,response:schema.responses(schema.article)},
  }, async req => success(await feed.article(account(req),req.params.articleId),req.id));
}
