import { Type } from '@sinclair/typebox';
import type { FastifyInstance } from 'fastify';
import { ErrorSchema, success } from '../../contracts/envelope.js';
import { candidates, providerKey, providerNames, sourceIds, sources } from '../../integrations/data-providers/catalog.js';
import type { ProviderStatus } from '../../integrations/data-providers/status.js';
import type { AdminRouteGuard } from '../admin/routes.js';
import { platforms, type Platform } from '../collection-config/plan.js';
import { collectionProviderKey, providerLabels, providersConfigured, validProviders, type CollectionProviders } from './collection.js';
import { accessPolicies, externalLinkProviderKey } from './access.js';
import { Envelope, Text, Strict, Nullable } from '../identity/schemas.js';
import { DomainError } from '../identity/store.js';
import type { RuntimeSettings } from '../runtime-settings/service.js';

const errors={400:ErrorSchema,401:ErrorSchema,403:ErrorSchema,409:ErrorSchema,503:ErrorSchema};
const ids=Type.Array(Type.String());
const vendor=Type.String({enum:Object.keys(providerLabels)});
const optional=Type.Unsafe<string|null>({type:['string','null'],enum:[...Object.keys(providerLabels),null]});
const selection={search:vendor,detail:vendor,fallback:optional,media:optional};
const providers=Type.Object({...selection,autoSwitch:Type.Optional(Type.Boolean())},Strict);
// An enum without a type prevents Ajv from coercing e.g. "true" or 1 into a paid opt-in.
const providerInput=Type.Object({...selection,autoSwitch:Type.Optional(Type.Unsafe<boolean>({enum:[true,false]}))},Strict);
const revision=Type.Integer({minimum:1});
const endpoint={
  provider:Type.String(),source:Type.String(),path:Type.String(),label:Type.String(),
  health:Type.String(),level:Nullable(Type.String()),checked:Nullable(Type.Number()),outcome:Nullable(Type.String()),called:Nullable(Type.Number()),
};
const report=Type.Object({
  revision,workerReady:Type.Boolean(),providers:Type.Record(Type.String(),Type.String()),
  configured:Nullable(ids),collectionConfigured:Nullable(ids),
  platformHealth:Type.Record(Type.String(),Type.Object({level:Nullable(Type.String()),checked:Nullable(Type.Number())})),
  collectionSources:Type.Array(Type.Object({platform:Type.String(),providers})),
  sources:Type.Array(Type.Object({id:Type.String(),label:Type.String(),selected:Type.String(),available:ids})),
  accessSources:Type.Array(Type.Object({
    id:Type.String(),label:Type.String(),mode:Type.String(),selected:Nullable(Type.String()),available:ids,
    lastCall:Nullable(Type.Object({provider:Type.String(),outcome:Type.String(),called:Type.Integer()})),
  })),
  endpoints:Type.Array(Type.Object(endpoint)),
  date:Type.String(),
  operations:Type.Array(Type.Object({...endpoint,module:Type.String(),capability:Type.String(),method:Type.String(),
    today:Nullable(Type.Object({calls:Type.Integer(),success:Type.Integer(),failed:Type.Integer(),
      restricted:Type.Integer(),averageMs:Nullable(Type.Integer())}))})),
});

export function registerProviderRoutes(app:FastifyInstance, settings:RuntimeSettings, status:ProviderStatus,
  {auth,csrf,scope}:AdminRouteGuard) {
 app.get('/admin/api/v1/link-providers',{preHandler:auth,schema:{response:{200:Envelope(report),...errors}}},async (req,reply)=>{
  reply.header('Cache-Control','no-store');
  const [state,configured,collectionConfigured,metrics,platformHealth,access]=await Promise.all([
   settings.load(),status.configured(),status.configured('collection'),status.report(),status.platformHealth(),
   Promise.all(sourceIds.map(async id=>{
    const {mode,providers}=accessPolicies[id];
    return {id,label:sources[id],mode,providers,lastCall:providers.length ? await status.lastAccess(id) : null};
   }))]);
  return success({revision:state.revision,workerReady:configured!==null,providers:providerNames,platformHealth,
   ...metrics,configured,collectionConfigured,endpoints:metrics.operations.filter(item=>item.module==='import'),
   collectionSources:platforms.map(platform=>({platform,providers:state.values[collectionProviderKey(platform)]})),
   accessSources:access.map(({providers,...source})=>({...source,
    selected:state.values[externalLinkProviderKey(source.id)] ?? null,
    available:providers.filter(provider=>configured?.includes(provider))})),
   sources:sourceIds.map(id=>({id,label:sources[id],selected:state.values[providerKey(id)],
    available:candidates(id).filter(provider=>configured?.includes(provider))}))},req.id);
 });
 app.put<{Params:{source:Platform};Body:{providers:CollectionProviders;revision:number}}>(
  '/admin/api/v1/link-providers/collection/:source',{preHandler:[auth,csrf],schema:{
   params:Type.Object({source:Type.Union(platforms.map(id=>Type.Literal(id)))},Strict),
   body:Type.Object({revision,providers:providerInput},Strict),response:{200:Envelope(Type.Object({revision})),...errors},
  }},async req=>{
   if(scope(req).role!=='superadmin')throw new DomainError(403,'ADMIN_FORBIDDEN');
   const {source}=req.params;
   const {providers:target,revision}=req.body;
   if(!validProviders(source,target))throw new DomainError(400,'COLLECTION_PROVIDER_INVALID');
   const available=await status.configured('collection');
   if(!available || !providersConfigured(target,available))
    throw new DomainError(503,'LINK_PROVIDER_NOT_CONFIGURED');
   // Keep the disabled shape identical to the original defaults so resetting removes the override.
   const {autoSwitch,...selection}=target;
   const saved=await settings.save('link-providers',{[collectionProviderKey(source)]:autoSwitch?target:selection},revision,scope(req),req.id);
   return success({revision:saved.revision},req.id);
 });
 for (const {path,key,allowed} of [
  {path:'/admin/api/v1/link-providers/:source',key:providerKey,allowed:candidates},
  {path:'/admin/api/v1/link-providers/access/:source',key:externalLinkProviderKey,allowed:(source:typeof sourceIds[number])=>accessPolicies[source].providers},
 ]) app.put(path,{preHandler:[auth,csrf],schema:{
  params:Type.Object({source:Type.Union(sourceIds.map(s=>Type.Literal(s)))},Strict),
  body:Type.Object({revision,provider:Text(64)},Strict),
  response:{200:Envelope(Type.Object({revision})),...errors},
 }},async req=>{
  if(scope(req).role!=='superadmin')throw new DomainError(403,'ADMIN_FORBIDDEN');
  const {source}=req.params as {source:typeof sourceIds[number]};
  const {revision,provider}=req.body as {revision:number;provider:string};
  const target=allowed(source).find(id=>id===provider);
  if(!target)throw new DomainError(400,'LINK_PROVIDER_UNSUPPORTED');
  if(!(await status.configured())?.includes(target))throw new DomainError(503,'LINK_PROVIDER_NOT_CONFIGURED');
  const saved=await settings.save('link-providers',{[key(source)]:target},revision,scope(req),req.id);
  return success({revision:saved.revision},req.id);
 });
}
