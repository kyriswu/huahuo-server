import { Redis } from 'ioredis';
import { Attachments } from '../modules/diagnostics/attachments.js';
import { InvestigationThreads } from '../modules/diagnostics/threads.js';
import { InvestigationTools } from '../modules/diagnostics/agent-tools.js';
import { CodeIndex } from '../modules/diagnostics/code-index.js';
import fastifyStatic from '@fastify/static';
import { join, resolve } from 'node:path';
import { TaskService } from '../modules/tasks/service.js';
import { createDependencies, poolFor } from '../plugins/dependencies.js';
import { buildBase, type BuildOptions } from './base.js';
import { AuthLimits } from '../modules/identity/auth-limits.js';
import { AdminService } from '../modules/admin/service.js';
import { registerAdminRoutes } from '../modules/admin/routes.js';
import { AiTemplateCatalog } from '../modules/ai-templates/catalog.js';
import { HomeModules } from '../modules/app-configs/home-modules.js';
import { AppConfigs } from '../modules/app-configs/service.js';
import { TagBackgrounds } from '../modules/system-tags/backgrounds.js';
import { ProviderStatus } from '../integrations/data-providers/status.js';
import {RuntimeSettings} from '../modules/runtime-settings/service.js';
import {ProcessingNodes} from '../modules/processing-nodes/service.js';
import {ProcessingNodeJobs} from '../modules/processing-nodes/jobs.js';
import { ComputeStatusCache } from '../modules/processing-nodes/compute-status.js';
import { AdminRedemptionCodes } from '../modules/membership-redemption/admin-service.js';
import { diagnosticSettings } from '../modules/diagnostics/config.js';
import { diagnosticPool, PostgresBusinessReader } from '../modules/diagnostics/database.js';
import { HarnessComposer } from '../modules/diagnostics/remote.js';
import { LokiReader } from '../modules/diagnostics/loki.js';
import { DiagnosticService } from '../modules/diagnostics/service.js';
import { RuntimeDiagnostics } from '../modules/diagnostics/runtime.js';
import { KubernetesDashboard } from '../modules/admin/kubernetes-dashboard.js';
import { createAdminKubernetesTransport, readCurrentNodeUsage, readCurrentPodUsage } from '../modules/admin/workload-pods.js';
import { storageFor } from '../modules/storage/port.js';
export async function buildAdminServer(options: BuildOptions) {
  const { config } = options;
  if (config.role !== 'admin') throw new Error('INVALID_ADMIN_ROLE');
  const secret = config.adminSessionSecret;
  if (!secret) throw new Error('ADMIN_SECRET_MISSING');

  const dependencies = options.dependencies ?? createDependencies(config);
  const pool = dependencies.pool ?? poolFor(config);
  const app = await buildBase({ ...options, dependencies });
  if (!dependencies.pool) app.addHook('onClose', async () => { await pool.end(); });

  const uiRoot = resolve('dist/admin-ui');
  await app.register(fastifyStatic, {
    root: join(uiRoot, 'assets'),
    prefix: '/admin/assets/',
    cacheControl: false,
    dotfiles: 'ignore',
    index: false,
  });
  const nodes=new ProcessingNodes(pool,config);app.addHook('onClose',()=>nodes.close());
  const nodeJobs=new ProcessingNodeJobs(pool,config);app.addHook('onClose',()=>nodeJobs.close());
  const asrStatus = new ComputeStatusCache(config.queuePrefix, dependencies.cache);
  const documentStatus = new ComputeStatusCache(config.queuePrefix, dependencies.cache, 'document-parser');
  const homeModules = dependencies.cache && new HomeModules(pool, config, dependencies.cache, undefined, app.log);
  const adminService = new AdminService(pool,secret,new AuthLimits(dependencies.cache, config.queuePrefix));
  let threads:InvestigationThreads|undefined;
  let diagnostics: DiagnosticService | undefined;
  try {
    const settings = diagnosticSettings(config);
    if (settings) {
      const readerPool = diagnosticPool(settings,config);
      app.addHook('onClose', async () => { await readerPool.end(); });
      const storage = storageFor(config);
      const reads={read:storage.read.bind(storage)},composer=new HarnessComposer(settings);
      const redis=new Redis(config.redisQueueUrl,{maxRetriesPerRequest:1,commandTimeout:8000,connectTimeout:2000});
      redis.on('error',()=>{});
      const prefix='{'+config.queuePrefix+'-diagnostics-test}';
      diagnostics = new DiagnosticService(settings,config,new PostgresBusinessReader(readerPool,settings.databaseUrl),
        reads,composer,new LokiReader(settings),new Attachments(redis,prefix));
      const kube = createAdminKubernetesTransport();
      const dashboard = new KubernetesDashboard(kube, false, settings.environment);
      const runtime = new RuntimeDiagnostics(settings, {
        overview: () => dashboard.overview(),
        ...(kube && { podUsage: (name: string) => readCurrentPodUsage(kube, name), nodeUsage: () => readCurrentNodeUsage(kube) }),
      });
      threads=new InvestigationThreads(redis,prefix,settings.signingKey,new InvestigationTools(diagnostics,new CodeIndex(reads),composer,runtime),
        owner=>adminService.investigationScope(owner,config.feishuLogin));
      app.addHook('onReady',async()=>threads!.start());
      app.addHook('onClose',async()=>{await threads!.close();redis.disconnect();});
    }
  } catch {
    app.log.warn({ event: 'diagnostics.configuration.invalid' }, 'Diagnostic service disabled because its configuration is invalid');
  }
  const tagFiles = new TagBackgrounds(pool, config, dependencies.cache);
  registerAdminRoutes(app, adminService, config, new TaskService(pool, secret), {tagFiles,providers:new ProviderStatus(config.queuePrefix,dependencies.cache),settings:new RuntimeSettings(pool,config),nodes,nodeJobs,aiTemplates:new AiTemplateCatalog(pool),asrStatus,documentStatus,appConfigs:new AppConfigs(pool,config,homeModules),redemptionCodes:new AdminRedemptionCodes(pool,secret),diagnostics,threads}, reply => (
    reply
      .header('X-Content-Type-Options', 'nosniff')
      .header('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
      .header('Cache-Control', 'private, no-store')
      .sendFile('index.html', uiRoot)
  ));
  return app;
}
