import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import type { AppConfig } from '../../config/config.js';
import { ErrorSchema } from '../../contracts/envelope.js';
import { withRequestCancellation } from '../../http/request-cancellation.js';
import type { Dependencies } from '../../plugins/dependencies.js';
import { idempotencyKey } from '../identity/routes.js';
import { Strict } from '../identity/schemas.js';
import { assertScope, DomainError } from '../identity/store.js';
import { readTrustedScope } from '../identity/trusted-scope.js';
import { linkLookup, reserveLookup } from './lookup.js';
import { createLinkProbe } from './transport.js';
import { LinkRepository } from './repository.js';
import { ExternalLinks } from './service.js';
import { parseSourceUrl } from './source.js';

const unavailable='<!doctype html><html lang="zh-CN"><meta charset="utf-8">'+
  '<meta name="viewport" content="width=device-width,initial-scale=1"><title>原文暂时无法访问</title>'+
  '<style>body{display:grid;place-content:center;min-height:90vh;color:#586276;font:16px system-ui}</style>'+
  '<body>原文暂时无法访问</body></html>';

export function registerExternalLinks(app:FastifyInstance,pool:pg.Pool,
  config:AppConfig,cache:Dependencies['cache']) {
  const worker=linkLookup(config,cache);
  app.addHook('onClose',worker.close);
  const pages=createLinkProbe();
  app.addHook('onClose',pages.close);
  const links=new ExternalLinks({
    store:new LinkRepository(pool,config.appTokenSecret!),
    prefix:config.queuePrefix,cache,probe:pages.probe,lookup:worker.lookup,collected:worker.collected,
  });
  app.get<{Querystring:{sourceUrl:string}}>('/api/v1/links/open',{
    exposeHeadRoute:false,
    schema:{
      tags:['Links'],security:[{bearerAuth:[]}],summary:'在 WebView 中打开原文',
      description:'携带登录态，将完整原始网址作为唯一查询参数 sourceUrl 传入。关闭自动重定向，仅用 302 Location 打开第三方页面。',
      querystring:Type.Object({sourceUrl:Type.String({minLength:1,maxLength:8192,pattern:'^[Hh][Tt][Tt][Pp][Ss]?://[^\\s]+$'})},Strict),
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
      const checkSession=async (paid=false)=>{
        await assertScope(pool,scope);
        return !paid || reserveLookup(cache,config.queuePrefix,scope.userId);
      };
      await checkSession();
      const target=parseSourceUrl(req.query.sourceUrl);
      const started=performance.now();
      const report=(stage:string,outcome:string,platform?:string,durationMs?:number)=>{
        req.log.info({event:'external_link.stage',stage,outcome,platform,durationMs,
          transport:stage==='probe' ? pages.transport : undefined},'Original link decision');
      };
      const url=target && await withRequestCancellation(reply,signal=>
        links.open(target,AbortSignal.any([signal,AbortSignal.timeout(20_000)]),checkSession,report));
      report('delivery',!target?'unsupported_source':url?'redirect':'unavailable',undefined,Math.round(performance.now()-started));
      if (url) return reply.redirect(url,302);
    } catch (error) {
      if (error instanceof DomainError && error.statusCode===401) throw error;
      // Never log provider responses, upstream URLs, or signed query strings.
      req.log.warn({event:'external_link.open_failed'},'External link unavailable');
    }
    return reply.type('text/html; charset=utf-8').send(unavailable);
  });
}
