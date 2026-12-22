import { businessRoles, catalogAuthorized, FeishuLoginError, flowCookie, redeemFeishuLogin, startFeishuLogin } from '../../integrations/feishu-login.js';
import { TaskService } from '../tasks/service.js';
import { TaskSchema,MutationSchema,taskErrors } from '../tasks/routes.js';
import { idempotencyKey } from '../identity/routes.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Type } from '@sinclair/typebox';
import { ErrorSchema, success } from '../../contracts/envelope.js';
import { AcsComputeStatusSchema, ComputeStatusSchema } from '../../contracts/compute-status.js';
import type { AppConfig } from '../../config/config.js';
import { DomainError } from '../identity/store.js';
import { AdminService, type AdminScope } from './service.js';
import { Envelope, Text, Strict, Id } from '../identity/schemas.js';
import { AdminUserList, AdminUserQuery } from './user-schemas.js';
import {NodeSchema,ConfigurationResponse} from './configuration-schemas.js';
import { registerAiTemplateAdminRoutes } from '../ai-templates/admin-routes.js';
import type { AiTemplateCatalog } from '../ai-templates/catalog.js';
import { registerAppConfigAdminRoutes } from '../app-configs/routes.js';
import type { AppConfigs } from '../app-configs/service.js';
import { registerRedemptionCodeAdminRoutes } from '../membership-redemption/admin-routes.js';
import { registerSystemTagAdminRoutes } from '../system-tags/admin-routes.js';
import { SystemTags } from '../system-tags/service.js';
import { registerCollectionConfigRoutes } from '../collection-config/admin-routes.js';
import { CollectionConfig } from '../collection-config/service.js';
import type { AdminRedemptionCodes } from '../membership-redemption/admin-service.js';
import type {ProcessingNodes} from '../processing-nodes/service.js';
import type {ProcessingNode} from '../processing-nodes/model.js';
import type { LinkProviderStatus } from '../../integrations/link-resolution/status.js';
import { candidates, providerKey, providerNames, sourceIds, sources } from '../../integrations/link-resolution/catalog.js';
import type {RuntimeSettings} from '../runtime-settings/service.js';
import type {Category,Values} from '../runtime-settings/registry.js';
import type {AdminDocumentTrials} from './document-trials.js';
import type {ProcessingNodeJobs} from '../processing-nodes/jobs.js';
import type { ComputeStatusCache } from '../processing-nodes/compute-status.js';
import {streamState} from '../../lib/state-stream.js';
import { registerClientLogAdmin } from '../client-logs/admin.js';
import { registerDiagnosticRoutes } from '../diagnostics/routes.js';
import type { DiagnosticService } from '../diagnostics/service.js';
import { registerAsrLogAdminRoutes } from './asr-logs.js';
import { registerDocumentParseLogAdminRoute } from './document-parse-logs.js';
import { registerWorkloadPodAdminRoutes } from './workload-pods.js';
import { DefaultAssetAdmin, registerDefaultAssetAdminRoutes } from '../default-content-assets/admin.js';
declare module 'fastify' { interface FastifyRequest { adminScope?:AdminScope; } }
export interface AdminRouteGuard {
 auth: (req: FastifyRequest) => Promise<void>;
 csrf: (req: FastifyRequest) => Promise<void>;
 scope: (req: FastifyRequest) => AdminScope;
}
function sessionCookie(req:FastifyRequest){
 const values=(req.headers.cookie??'').split(';').map(x=>x.trim()).filter(x=>x.startsWith('hh_admin_session='));
 if(values.length!==1)return undefined;return values[0]!.slice('hh_admin_session='.length);
}
export function registerAdminRoutes(
 app: FastifyInstance,
 service: AdminService,
 config: AppConfig,
 tasks: TaskService,
 configuration:{links:LinkProviderStatus;settings:RuntimeSettings;nodes:ProcessingNodes;nodeJobs:ProcessingNodeJobs;trials:AdminDocumentTrials;aiTemplates:AiTemplateCatalog;asrStatus:ComputeStatusCache;documentStatus:ComputeStatusCache;appConfigs:AppConfigs;redemptionCodes:AdminRedemptionCodes;diagnostics?:DiagnosticService},
 renderPage: (reply: FastifyReply) => FastifyReply,
){
 app.decorateRequest('adminScope');
 const cookie=(value:string,maxAge:number)=>`hh_admin_session=${value}; HttpOnly; SameSite=Strict; Path=/admin; Max-Age=${maxAge}${config.appEnv==='production'?'; Secure':''}`;
 const origin=(req:FastifyRequest)=>{
  const source=req.headers.origin;
  if(!source || (source!==config.adminOrigin && source!==config.adminLanOrigin))throw new DomainError(403,'CSRF_ORIGIN_INVALID');
 };
 const auth=async(req:FastifyRequest)=>{req.adminScope=await service.authenticate(sessionCookie(req), config.feishuLogin);};
 const csrf=async(req:FastifyRequest)=>{origin(req);service.checkCsrf(sessionCookie(req)??'',req.headers['x-csrf-token']);};
 const scope=(req:FastifyRequest)=>{if(!req.adminScope)throw new DomainError(401,'ADMIN_UNAUTHORIZED');return req.adminScope;};
 registerAiTemplateAdminRoutes(app,configuration.aiTemplates,{auth,csrf,scope});
 registerAppConfigAdminRoutes(app,configuration.appConfigs,{auth,csrf,scope});
 registerDefaultAssetAdminRoutes(app,new DefaultAssetAdmin(tasks.pool),{auth,csrf,scope});
 registerRedemptionCodeAdminRoutes(app,configuration.redemptionCodes,{auth,csrf,scope});
 registerSystemTagAdminRoutes(app,new SystemTags(tasks.pool),{auth,csrf,scope});
 registerCollectionConfigRoutes(app,new CollectionConfig(tasks.pool),{auth,csrf,scope});
 registerClientLogAdmin(app,tasks.pool,config,{auth,scope});
 registerDiagnosticRoutes(app,{auth,csrf,scope},config,configuration.diagnostics);
 registerAsrLogAdminRoutes(app,tasks.pool,auth);
 registerDocumentParseLogAdminRoute(app,tasks.pool,auth);
 registerWorkloadPodAdminRoutes(app,auth,undefined,tasks.pool);
 const adminSchema=Type.Object({canReadClientLogs:Type.Optional(Type.Boolean()),adminId:Id,username:Type.String(),role:Type.Union([Type.Literal('operator'),Type.Literal('superadmin')])});
 const errors={400:ErrorSchema,401:ErrorSchema,403:ErrorSchema,404:ErrorSchema,409:ErrorSchema,429:ErrorSchema};
 const feishuClient = 'huahuo-admin', callbackPath = '/admin/api/v1/feishu/callback';
 app.get('/admin/api/v1/roles', async (req, reply) => {
  const settings = config.feishuLogin;
  const headers = new Headers();
  for (const key of ['authorization', 'x-auth-client', 'x-auth-environment']) {
   const value = req.headers[key]; if (typeof value === 'string') headers.set(key, value);
  }
  if (!settings || !catalogAuthorized(settings, feishuClient, headers)) throw new DomainError(401, 'ADMIN_UNAUTHORIZED');
  return reply.header('Cache-Control', 'no-store').send({ roles: businessRoles });
 });
 app.get('/admin/api/v1/login-method', async req => success({ feishu: Boolean(config.feishuLogin) }, req.id));
 const requireFeishu = () => {
  if (!config.feishuLogin) throw new DomainError(404, 'FEISHU_LOGIN_DISABLED');
  return config.feishuLogin;
 };
 app.get('/admin/api/v1/feishu/start', async (req, reply) => {
  const settings = requireFeishu();
  // Both loopback names can reach this page. Bind the flow cookie on the callback host.
  const canonical = new URL(settings.appOrigin);
  const loopbackHosts = new Set(['localhost', '127.0.0.1', '[::1]']);
  if (loopbackHosts.has(canonical.hostname) && req.headers.host !== canonical.host
      && [...loopbackHosts].some(host => req.headers.host === host + (canonical.port ? ':' + canonical.port : ''))) {
   return reply.redirect(settings.appOrigin + '/admin/api/v1/feishu/start', 303);
  }
  try {
   const begin = await startFeishuLogin(settings, feishuClient, callbackPath);
   return reply.header('Referrer-Policy', 'no-referrer').header('Set-Cookie', begin.cookie).redirect(begin.location, 303);
  } catch (error) { throw new DomainError(error instanceof FeishuLoginError ? error.status : 503, 'FEISHU_LOGIN_UNAVAILABLE'); }
 });
 app.get(callbackPath, async (req, reply) => {
  const settings = requireFeishu();
  const clear = flowCookie(settings, feishuClient, callbackPath);
  reply.header('Referrer-Policy', 'no-referrer');
  try {
   const identity = await redeemFeishuLogin(settings, feishuClient, req.headers.cookie ?? '', (req.query as { ticket?: unknown }).ticket);
   const session = await service.loginWithFeishu(identity, req.id);
   return reply.header('Set-Cookie', [clear, cookie(session.cookie, 28800)]).redirect('/admin', 303);
  } catch (error) {
   if (error instanceof FeishuLoginError || error instanceof DomainError) {
    const status = error instanceof FeishuLoginError ? error.status : error.statusCode;
    return reply.header('Set-Cookie', status === 403 ? [clear, cookie('', 0)] : clear).redirect(status === 403 ? '/admin?feishu=denied' : '/admin?feishu=failed', 303);
   }
   throw error;
  }
 });
 app.post('/admin/api/v1/login',{
  preHandler:async req=>origin(req),schema:{body:Type.Object({username:Text(64),password:Type.String({minLength:1,maxLength:128})},Strict),response:{200:Envelope(Type.Object({admin:adminSchema,csrfToken:Type.String()})),...errors}},
 },async(req,reply)=>{
  if (config.feishuLogin) throw new DomainError(403, 'FEISHU_LOGIN_REQUIRED');
  const input=req.body as {username:string;password:string};const result=await service.login(input.username,input.password,req.ip,req.id);
  reply.header('Set-Cookie',cookie(result.cookie,28800));return success({admin:result.admin,csrfToken:result.csrfToken},req.id);
 });
 const sessionResponse = { 200: Envelope(Type.Object({ admin: adminSchema, csrfToken: Type.String() })), ...errors };
 const currentSession = async (req: FastifyRequest) => {
  const s = scope(req);
  return success({ admin: { adminId: s.adminId, username: s.username, role: s.role, ...(s.canReadClientLogs && { canReadClientLogs:true }) }, csrfToken: service.csrf(sessionCookie(req)!) }, req.id);
 };
 app.get('/admin/api/v1/me', { preHandler: auth, schema: { response: sessionResponse } }, currentSession);
 app.get('/admin', { schema: { response: sessionResponse } }, async (req, reply) => {
  reply.header('Vary', 'Accept');
  const acceptsHtml = req.headers.accept?.split(',').some(value => {
   const [mediaType, ...parameters] = value.split(';');
   return mediaType?.trim().toLowerCase() === 'text/html'
    && !parameters.some(parameter => /^q\s*=\s*0(?:\.0*)?$/i.test(parameter.trim()));
  });
  if (acceptsHtml) return renderPage(reply);
  await auth(req);
  return currentSession(req);
 });
 app.post('/admin/api/v1/logout',{preHandler:[auth,csrf],schema:{response:{200:Envelope(Type.Object({revoked:Type.Boolean()})),...errors}}},async(req,reply)=>{
  const out=await service.logout(scope(req),req.id);reply.header('Set-Cookie',cookie('',0));return success(out,req.id);
 });
 app.post('/admin/api/v1/sessions/:adminId/revoke',{preHandler:[auth,csrf],schema:{params:Type.Object({adminId:Id},Strict),body:Type.Object({reason:Text(500)},Strict),response:{200:Envelope(Type.Object({revokedCount:Type.Integer()})),...errors}}},async req=>{
  return success(await service.revoke(scope(req),(req.params as {adminId:string}).adminId,(req.body as {reason:string}).reason,req.id),req.id);
 });
 app.get('/admin/api/v1/users', {
  preHandler: auth,
  schema: { querystring: AdminUserQuery, response: { 200: Envelope(AdminUserList), ...errors } },
 }, async req => success(await service.users(scope(req), req.query as AdminUserQuery, req.id), req.id));
 app.get('/admin/api/v1/tasks/:taskId',{preHandler:auth,schema:{params:Type.Object({taskId:Id},Strict),response:{200:Envelope(Type.Object({task:TaskSchema})),...taskErrors}}},async req=>success(await tasks.adminDetail(scope(req),(req.params as {taskId:string}).taskId),req.id));
 app.post('/admin/api/v1/tasks/:taskId/retry',{preHandler:[auth,csrf],schema:{params:Type.Object({taskId:Id},Strict),body:Type.Object({reason:Text(500)},Strict),response:{200:Envelope(MutationSchema),...taskErrors}}},async req=>success(await tasks.adminRetry(scope(req),(req.params as {taskId:string}).taskId,idempotencyKey(req,'required')!,(req.body as {reason:string}).reason,req.id),req.id));
 app.get('/admin/api/v1/resources/:resourceId',{preHandler:auth,schema:{params:Type.Object({resourceId:Id},Strict),response:{200:Envelope(Type.Object({resourceId:Id,userId:Id,referenceCount:Type.Integer({minimum:0}),fileName:Type.String(),mimeType:Type.String(),sizeBytes:Type.Integer(),status:Type.String(),createdAt:Type.String()})),...errors}}},async req=>success(await service.resource(scope(req),(req.params as {resourceId:string}).resourceId,req.id),req.id));
 app.get('/admin/api/v1/link-providers',{preHandler:auth,schema:{response:{200:Envelope(Type.Object({
  revision:Type.Integer(),workerReady:Type.Boolean(),providers:Type.Record(Type.String(),Type.String()),
  platformHealth:Type.Record(Type.String(),Type.Object({level:Type.Union([Type.String(),Type.Null()]),checked:Type.Union([Type.Number(),Type.Null()])})),
  sources:Type.Array(Type.Object({id:Type.String(),label:Type.String(),selected:Type.String(),available:Type.Array(Type.String())})),
  endpoints:Type.Array(Type.Object({provider:Type.String(),source:Type.String(),path:Type.String(),label:Type.String(),
   level:Type.Union([Type.String(),Type.Null()]),checked:Type.Union([Type.Number(),Type.Null()]),
   outcome:Type.Union([Type.String(),Type.Null()]),called:Type.Union([Type.Number(),Type.Null()])})),
 })),...errors}}},async req=>{
  const [state,configured,endpoints,platformHealth]=await Promise.all([configuration.settings.load(),configuration.links.configured(),
   configuration.links.snapshot(),configuration.links.platformHealth()]);
  return success({revision:state.revision,workerReady:configured!==null,providers:providerNames,endpoints,platformHealth,
   sources:sourceIds.map(id=>({id,label:sources[id],selected:state.values[providerKey(id)],
    available:candidates(id).filter(provider=>configured?.includes(provider))}))},req.id);
 });
 app.put('/admin/api/v1/link-providers/:source',{preHandler:[auth,csrf],schema:{
  params:Type.Object({source:Type.Union(sourceIds.map(s=>Type.Literal(s)))},Strict),
  body:Type.Object({revision:Type.Integer({minimum:1}),provider:Text(64)},Strict),
  response:{200:Envelope(Type.Object({revision:Type.Integer()})),...errors,503:ErrorSchema},
 }},async req=>{
  if(scope(req).role!=='superadmin')throw new DomainError(403,'ADMIN_FORBIDDEN');
  const {source}=req.params as {source:typeof sourceIds[number]};
  const {revision,provider}=req.body as {revision:number;provider:string};
  const target=candidates(source).find(id=>id===provider);
  if(!target)throw new DomainError(400,'LINK_PROVIDER_UNSUPPORTED');
  if(!(await configuration.links.configured())?.includes(target))throw new DomainError(503,'LINK_PROVIDER_NOT_CONFIGURED');
  const saved=await configuration.settings.save('link-providers',{[providerKey(source)]:target},revision,scope(req),req.id);
  return success({revision:saved.revision},req.id);
 });
 app.get('/admin/api/v1/configuration',{preHandler:auth,schema:{response:{200:Envelope(ConfigurationResponse),...errors}}},async req=>success(await configuration.settings.view(),req.id));
 app.put('/admin/api/v1/configuration/:category',{preHandler:[auth,csrf],bodyLimit:262144,schema:{
  params:Type.Object({category:Type.Union(['asr','rag','tasks','storage','billing','features','deployment'].map(c=>Type.Literal(c)))},Strict),
  body:Type.Object({revision:Type.Integer({minimum:1}),values:Type.Record(Type.String(),Type.Unknown())},Strict),
  response:{200:Envelope(Type.Object({revision:Type.Integer(),values:Type.Record(Type.String(),Type.Unknown()),updatedAt:Type.String()})),...errors,503:ErrorSchema},
 }},async req=>{
  const b=req.body as {revision:number;values:Values};
  const {category}=req.params as {category:Category};
  if(category==='asr' && scope(req).role!=='superadmin') throw new DomainError(403,'ADMIN_FORBIDDEN');
  if(category==='asr' && !(await configuration.asrStatus.readGpu().catch(()=>null))?.ackFallback) {
   throw new DomainError(503,'ASR_DUAL_COMPUTE_UNAVAILABLE');
  }
  return success(await configuration.settings.save(category,b.values,b.revision,scope(req),req.id),req.id);
 });
 for (const [workload,status] of [['asr',configuration.asrStatus],['document-parser',configuration.documentStatus]] as const) {
 app.get(`/admin/api/v1/${workload}/compute-status`, {
  preHandler: auth,
  schema: { response: { 200: Envelope(Type.Object({ snapshot: Type.Union([ComputeStatusSchema, Type.Null()]),
    gpu: Type.Optional(AcsComputeStatusSchema), gpuUnavailable: Type.Optional(Type.Boolean()), ackUnavailable: Type.Optional(Type.Boolean()) })), ...errors, 503: ErrorSchema } },
 }, async (req, reply) => {
  reply.header('Cache-Control', 'no-store');
  const [ack,gpu] = await Promise.allSettled([status.read(), workload==='asr' ? status.readGpu() : null]);
  const device = gpu.status==='fulfilled' ? gpu.value : null;
  if (ack.status==='rejected' && !device) throw new DomainError(503, workload==='asr'?'ASR_COMPUTE_STATUS_UNAVAILABLE':'DOCUMENT_COMPUTE_STATUS_UNAVAILABLE');
  return success({
   ...(ack.status==='fulfilled' ? {snapshot:ack.value} : {snapshot:null,ackUnavailable:true}),
   ...(device ? {gpu:device} : gpu.status==='rejected' ? {gpuUnavailable:true} : {}),
  }, req.id);
 });
 }
 app.get('/admin/api/v1/processing-nodes',{preHandler:auth,schema:{response:{200:Envelope(Type.Object({items:Type.Array(NodeSchema)})),...errors}}},async req=>success({items:await configuration.nodes.list()},req.id));
 app.put('/admin/api/v1/processing-nodes/:nodeId',{preHandler:[auth,csrf],schema:{
  params:Type.Object({nodeId:Id},Strict),body:Type.Object({revision:Type.Integer({minimum:0}),node:NodeSchema},Strict),
  response:{200:Envelope(NodeSchema),...errors},
 }},async req=>{const b=req.body as {revision:number;node:ProcessingNode};if(b.node.id!==(req.params as {nodeId:string}).nodeId)throw new DomainError(400,'PROCESSING_NODE_INVALID');return success(await configuration.nodes.update(b.node,b.revision,scope(req),req.id),req.id);});
 app.post('/admin/api/v1/processing-nodes/:nodeId/start',{preHandler:[auth,csrf],schema:{params:Type.Object({nodeId:Id},Strict),response:{202:Envelope(Type.Object({taskId:Id,state:Type.String()})),...errors,503:ErrorSchema}}},async(req,reply)=>{
  reply.code(202);return success(await configuration.settings.run(()=>configuration.nodeJobs.start((req.params as {nodeId:string}).nodeId,scope(req),req.id)),req.id);
 });
 const nodeStatus=async(nodeId:string)=>{
  const [observed,startup]=await Promise.all([configuration.nodes.observe(nodeId),configuration.nodeJobs.status(nodeId)]);
  const starting=startup?.state==='starting';
  return {...observed,...(starting&&observed.state==='offline'?{state:'starting' as const}:{}),canStart:config.processingNodes.cloudControlEnabled&&observed.canStart&&!starting,startup};
 };
 app.get('/admin/api/v1/processing-nodes/:nodeId/status',{preHandler:auth,schema:{params:Type.Object({nodeId:Id},Strict),response:{200:Envelope(Type.Unknown()),...errors}}},async(req,reply)=>{reply.header('Cache-Control','no-store');return success(await nodeStatus((req.params as {nodeId:string}).nodeId),req.id);});
 app.get('/admin/api/v1/processing-nodes/:nodeId/events',{preHandler:auth,schema:{params:Type.Object({nodeId:Id},Strict)}},async(req,reply)=>{
  const nodeId=(req.params as {nodeId:string}).nodeId;
  await streamState(reply,async()=>{
   if (req.adminScope?.feishuSubject) await auth(req);
   return nodeStatus(nodeId);
  },async changed=>{
   const wake=()=>{configuration.nodes.invalidateStatus(nodeId);changed();};
   const stopTask=await configuration.nodeJobs.watchNode(nodeId,wake);
   try{const stopMachine=await configuration.nodes.watchStatus(nodeId,wake);return ()=>{stopMachine();stopTask();};}catch(error){stopTask();throw error;}
  },()=>false,{kind:'node_status'});
 });
 const trials=configuration.trials;
 const trialAuth=async(req:FastifyRequest)=>{await auth(req);await trials.authorize(scope(req));};
 const trialErrors={...errors,503:ErrorSchema};
 const trialResponse={200:Envelope(Type.Unknown()),202:Envelope(Type.Unknown()),...trialErrors};
 app.get('/admin/api/v1/document-trials/capabilities',{preHandler:trialAuth,schema:{response:trialResponse}},async req=>success(await trials.capabilities(),req.id));
 app.post('/admin/api/v1/document-trials',{preHandler:[trialAuth,csrf],schema:{body:Type.Object({fileUrl:Text(8192)},Strict),response:trialResponse}},async(req,reply)=>{reply.code(202);return success(await trials.start(scope(req),{url:(req.body as {fileUrl:string}).fileUrl}),req.id);});
 const trialParams=Type.Object({trialId:Id},Strict);
 app.get('/admin/api/v1/document-trials/:trialId',{preHandler:trialAuth,schema:{params:trialParams,response:trialResponse}},async req=>success(trials.status(scope(req),(req.params as {trialId:string}).trialId),req.id));
 app.get('/admin/api/v1/document-trials/:trialId/events',{preHandler:trialAuth,schema:{params:trialParams}},async(req,reply)=>{
  const id=(req.params as {trialId:string}).trialId;
  await streamState(reply,async()=>{
   if (req.adminScope?.feishuSubject) await trialAuth(req);
   return trials.status(scope(req),id);
  },changed=>trials.watch(scope(req),id,changed),s=>s.state!=='running',{
   kind:'document_trial',terminalOutcome:s=>s.state==='failed'?'error':s.state==='cancelled'?'cancelled':'completed',
  });
 });
 app.get('/admin/api/v1/document-trials/:trialId/result',{preHandler:trialAuth,schema:{params:trialParams,response:trialResponse}},async req=>success(trials.result(scope(req),(req.params as {trialId:string}).trialId),req.id));
 app.delete('/admin/api/v1/document-trials/:trialId',{preHandler:[trialAuth,csrf],schema:{params:trialParams,response:trialResponse}},async req=>success(trials.cancel(scope(req),(req.params as {trialId:string}).trialId),req.id));
 // Unimplemented admin operations fail closed, including App JWT/Bearer attempts.
 app.all('/admin/*',{preHandler:auth},async()=>{throw new DomainError(404,'NOT_FOUND');});
}
