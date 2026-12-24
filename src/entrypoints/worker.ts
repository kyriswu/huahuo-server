import { loadConfig } from '../config/config.js';
import { createDependencies, poolFor } from '../plugins/dependencies.js';
import { createTaskWorkers } from '../apps/worker.js';
import { startGraphWorker } from '../modules/asset-graph/worker.js';
import { startNewsTagging } from '../modules/news-tagging/worker.js';
import { serve } from './runtime.js';
import { buildBase } from '../apps/base.js';
import { ApplicationMetrics } from '../plugins/metrics.js';
import { createConfiguredJevClient, JevService } from '../modules/jev/service.js';
import { ProcessingNodes } from '../modules/processing-nodes/service.js';

if (process.argv[2] === '--prepare-audio') {
  const { runAudioPreparation } = await import('./worker-audio.js');
  process.exitCode = await runAudioPreparation(process.argv.slice(3), loadConfig('worker'));
} else if (process.argv[2] === '--extract-audio') {
  const { runWorkerAudio } = await import('./worker-audio.js');
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    process.exitCode = await runWorkerAudio(process.argv.slice(3), abort.signal);
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
} else {
  const config=loadConfig('worker');const dependencies=createDependencies(config);
  const processingNodes = new ProcessingNodes(dependencies.pool!, config);
  try {
    await processingNodes.prepareDocumentAckCapacity();
  } finally {
    await processingNodes.close();
  }
  const metrics=new ApplicationMetrics(config);
  const background:{workers?:ReturnType<typeof createTaskWorkers>;graph?:ReturnType<typeof startGraphWorker>;
    tagging?:ReturnType<typeof startNewsTagging>}={};
  const app=await buildBase({config,dependencies,metrics,
    backgroundHealthy:()=>Boolean(background.workers?.healthy()) && (background.graph?.healthy()??true),
    backgroundActive:()=>(background.workers?.activeJobs()??0)+(background.graph?.activeJobs()??0)
      +(background.tagging?.activeJobs()??0)});
  const jev=createConfiguredJevClient(config,app.log);
  app.decorate('jev',new JevService(dependencies.pool!,jev));
  background.tagging=startNewsTagging(dependencies.pool!,config,app.log,jev);
  if(background.tagging)app.lifecycle.onDrain(background.tagging.drain);
  const workers=createTaskWorkers(dependencies.pool!,config,metrics,app.log,{cache:dependencies.cache});background.workers=workers;
  app.lifecycle.onDrain(()=>workers.drain());
  // Stop claiming and finish bounded local work before closing shared DB dependencies.
  const graphPool=config.assetGraphEnabled && config.assetGraphCompute && config.workerQueues.includes('generation')
    ? poolFor({...config,poolMax:Math.min(config.poolMax,config.assetGraphConcurrency,4)}) : undefined;
  graphPool?.on('error',()=>app.log.warn({event:'asset_graph.database_error'},'Asset graph connection interrupted'));
  background.graph=graphPool && startGraphWorker(graphPool,config,app.log,metrics,jev);
  if(background.graph)app.lifecycle.onDrain(background.graph.drain);
  app.addHook('preClose',async()=>{
    try{await Promise.all([workers.close(),background.graph?.close(),background.tagging?.close()]);}finally{await graphPool?.end();}
  });
  await serve(app,config);
}
