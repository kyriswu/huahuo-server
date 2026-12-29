import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import { ErrorSchema } from '../../contracts/envelope.js';
import { withRequestCancellation } from '../../http/request-cancellation.js';
import type { Dependencies } from '../../plugins/dependencies.js';
import type { WorldReader } from '../external-world/read.js';
import { idempotencyKey } from '../identity/routes.js';
import { Id, Strict } from '../identity/schemas.js';
import { DomainError } from '../identity/store.js';
import { readTrustedScope } from '../identity/trusted-scope.js';
import { linkLookup } from './lookup.js';
import { probeLink } from './probe.js';
import { LinkRepository } from './repository.js';
import { ExternalLinks } from './service.js';
import { createSourceReader } from './source.js';
import type { LinkReference } from './types.js';

const unavailable='<!doctype html><html lang="zh-CN"><meta charset="utf-8">'+
  '<meta name="viewport" content="width=device-width,initial-scale=1"><title>原文暂时无法访问</title>'+
  '<style>body{display:grid;place-content:center;min-height:90vh;color:#586276;font:16px system-ui}</style>'+
  '<body>原文暂时无法访问</body></html>';

export function registerExternalLinks(app:FastifyInstance,pool:pg.Pool,reader:WorldReader|undefined,
  config:AppConfig,cache:Dependencies['cache']) {
  const worker=linkLookup(config,cache);
  app.addHook('onClose',worker.close);
  const links=new ExternalLinks({
    source:createSourceReader(pool,reader),store:new LinkRepository(pool,config.appTokenSecret!),
    prefix:config.queuePrefix,cache,probe:probeLink,lookup:worker.lookup,
  });
  app.get<{Querystring:LinkReference}>('/api/v1/links/open',{
    exposeHeadRoute:false,
    schema:{
      tags:['Links'],security:[{bearerAuth:[]}],summary:'在网页中打开资讯或资产的原文',
      description:'article 使用资讯 ID，可指定领域的二级主题 topicId。asset 使用本人资产 ID。禁止传入目标 URL。成功时跟随 302，无法访问时展示统一提示页。',
      querystring:Type.Object({
        sourceType:Type.Union([Type.Literal('article'),Type.Literal('asset')]),
        sourceId:Type.String({minLength:1,maxLength:36}),topicId:Type.Optional(Id),
      },Strict),
      response:{
        200:Type.String({description:'原文暂时无法访问的 HTML 页面'}),
        302:Type.Null({description:'Location 为服务端已核验的原文地址，不可缓存'}),
        400:ErrorSchema,401:ErrorSchema,503:ErrorSchema,
      },
    },
  },async(req,reply)=>{
    const scope=readTrustedScope(req.headers,req.id);
    idempotencyKey(req,'forbidden');
    reply.header('Cache-Control','no-store').header('Referrer-Policy','no-referrer');
    try {
      const url=await withRequestCancellation(reply,signal=>
        links.open(scope,req.query,AbortSignal.any([signal,AbortSignal.timeout(20_000)])));
      if (url) return reply.redirect(url,302);
    } catch (error) {
      if (error instanceof DomainError && error.statusCode===401) throw error;
      // Never log provider responses, upstream URLs, or signed query strings.
      req.log.warn({event:'external_link.open_failed'},'External link unavailable');
    }
    return reply.type('text/html; charset=utf-8').send(unavailable);
  });
}
