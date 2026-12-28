import { assetSources, isLinkSource, type SourceFor } from '../../contracts/asset-source.js';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { identifyPlatform, linkFailureMessage, LinkExtractor, LinkError, LinkTranscriptPending } from '../../lib/link-extraction/index.js';
import { idempotent } from '../../lib/idempotency.js';
import { resolveTraceId } from '../../lib/trace.js';
import { assertScope, DomainError, transaction, type Scope } from '../identity/store.js';
import { enqueueIntent, event, hash, linkExtractionKind, newTaskMaxAttempts, type TaskState } from '../tasks/model.js';
import type { TaskEngine, Attempt } from '../tasks/engine.js';
import type { StorageService } from '../storage/service.js';
import { contentAssetPartImageView } from './content-asset-image-view.js';
import { enqueueLinkOutline } from '../funasr/recording-outline.js';
import { validateRunVariables } from '../ai-templates/model.js';
import type { ContentAssetService } from './service.js';
import type { LinkMediaJobs } from './link-media.js';
import { linkResolutionRun, parkLinkTranscript } from './link-transcript.js';

export interface LinkExtractionInput {
  sourceKind: SourceFor<'link'>;
  url: string;
  thoughts?: string;
}

export async function submitLink(assets: ContentAssetService, scope: Scope, key: string,
  {sourceKind,url,thoughts:instruction}: LinkExtractionInput) {
  identifyPlatform(url, assets.config?.huahuoShareHost);
  const thoughts = instruction?.trim();
  validateRunVariables(thoughts ? {thoughts} : undefined);
  const payload = thoughts ? {sourceKind,url,thoughts} : {sourceKind,url};
  // The old header is a session UUID. New headers length-prefix the URL so both fields may contain newlines.
  const funAsr = assets.config?.funAsr;
  const header = JSON.stringify({sourceKind,sessionId:scope.sessionId,authMethod:scope.authMethod,urlLength:url.length,
    transcriptCredits:assets.config?.linkTranscriptCredits,
    ...(funAsr?.role === 'api-server' && {asrCredits:funAsr.taskCredits,waitForVoiceprint:true})});
  return transaction(assets.pool, async tx => {
    await assertScope(tx,scope);
    const receipt = await idempotent(tx, assets.secret, scope.userId, 'content-asset.link-extraction', key, payload, async () => {
      const taskId = randomUUID();
      const inputId = randomUUID();
      await tx.query('INSERT INTO task_inputs(id,user_id,body) VALUES ($1,$2,$3)',
        [inputId,scope.userId,header+'\n'+url+(thoughts ?? '')]);
      await tx.query(`INSERT INTO tasks(id,user_id,kind,queue,state,trace_id,max_attempts,input_id)
        VALUES ($1,$2,$3,'extraction','queued',$4,$5,$6)`,
        [taskId,scope.userId,linkExtractionKind,resolveTraceId(scope.traceId),newTaskMaxAttempts(),inputId]);
      await enqueueIntent(tx,taskId);
      await event(tx,taskId);
      return {taskId};
    });
    // Old synchronous receipts have no task ID. Never repeat an already committed import.
    if (!receipt.taskId) throw new DomainError(409,'LINK_LEGACY_RECEIPT');
    return receipt;
  });
}

export async function readLinkTask(pool: pg.Pool, storage: StorageService, scope: Scope, taskId: string) {
  const data = await transaction(pool, async tx => {
    await assertScope(tx,scope);
    const {rows:[row]} = await tx.query<{
      state: TaskState; error_code: string | null; retryable: boolean;
      outline_id: string | null; outline_state: TaskState; outline_markdown: string; outline_error: string | null; can_retry: boolean;
      asset_id: string | null; title: string; markdown: string; platform: string; content_type: string;
    }>(`SELECT o.id AS outline_id,o.state AS outline_state,r.result_text AS outline_markdown,
        o.error_code AS outline_error,(o.retryable AND o.attempt_no < 9 AND o.error_code IS DISTINCT FROM 'LINK_OUTLINE_OUTCOME_UNKNOWN') AS can_retry,t.state,t.error_code,t.retryable,a.content_asset_id AS asset_id,a.title,
        coalesce(p.content_markdown,'') AS markdown,j.source_platform AS platform,j.source_content_type AS content_type
      FROM tasks t LEFT JOIN content_jobs j ON j.task_id=t.id AND j.operation='import'
      LEFT JOIN content_assets a ON a.content_asset_id=j.content_asset_id AND a.user_id=t.user_id AND a.state='active'
      LEFT JOIN content_asset_parts p ON p.content_asset_id=a.content_asset_id AND p.part='raw'
      LEFT JOIN tasks o ON o.id=j.outline_task_id AND o.user_id=t.user_id AND o.kind='content-asset.link-outline'
      LEFT JOIN ai_template_runs r ON r.id=o.id AND r.user_id=t.user_id AND r.content_asset_id=a.content_asset_id
        AND r.scene_key='content_asset_outline' AND r.state='succeeded'
      WHERE t.id=$1 AND t.user_id=$2 AND t.workspace_id IS NULL AND t.kind=$3`, [taskId,scope.userId,linkExtractionKind]);
    if (!row) throw new DomainError(404,'TASK_NOT_FOUND');
    const status = {taskId,state:row.state};
    if (row.state === 'succeeded') {
      if (!row.asset_id) throw new DomainError(404,'CONTENT_ASSET_NOT_FOUND');
      return {...status,result:{contentAssetId:row.asset_id,title:row.title,markdown:row.markdown,
        platform:row.platform,contentType:row.content_type,
        ...(row.outline_id && {outline:{taskId:row.outline_id,state:row.outline_state,
          ...(row.outline_state==='succeeded' && {markdown:row.outline_markdown}),
          ...(row.outline_state==='failed' && {error:{code:row.outline_error ?? 'TASK_EXECUTION_FAILED',retryable:row.can_retry}})}})}};
    }
    if (row.state === 'failed') {
      const code = row.error_code ?? 'LINK_EXTRACTION_FAILED';
      return {...status,error:{code,userMessage:linkFailureMessage(code),retryable:row.retryable}};
    }
    return status;
  });
  if ('result' in data) {
    const view = await contentAssetPartImageView(storage,scope,{contentMarkdown:data.result.markdown});
    data.result.markdown = view.contentMarkdown;
    const outline = data.result.outline;
    if (outline?.markdown) outline.markdown = (await contentAssetPartImageView(storage,scope,{contentMarkdown:outline.markdown})).contentMarkdown;
  }
  return data;
}

export class LinkExtractionJobs {
  constructor(private readonly assets: ContentAssetService, private readonly extractor: LinkExtractor,
    private readonly media?: LinkMediaJobs) {}

  async execute(attempt: Attempt, engine: TaskEngine) {
    const task = attempt.task;
    const {rows:[input]} = await this.assets.pool.query<{body:string}>(`SELECT i.body FROM task_inputs i
      JOIN users u ON u.id=i.user_id AND u.status='active' AND u.deleted_at IS NULL
      WHERE i.id=$1 AND i.user_id=$2 AND i.workspace_id IS NULL`, [task.input_id,task.user_id]);
    if (!task.user_id || !input) return engine.fail(attempt,'LINK_INPUT_UNAVAILABLE',false);
    const boundary = input.body.indexOf('\n');
    if (boundary < 0) return engine.fail(attempt,'LINK_INPUT_UNAVAILABLE',false);
    const header = input.body.slice(0,boundary);
    // Already queued imports store only the session UUID on the first line.
    const payload = input.body.slice(boundary+1);
    const {sessionId,authMethod,urlLength,asrCredits,transcriptCredits,waitForVoiceprint,sourceKind: savedSource} = header.startsWith('{')
      ? JSON.parse(header) as {sourceKind?:string;sessionId:string;authMethod?:Scope['authMethod'];urlLength:number;asrCredits?:number;transcriptCredits?:number;waitForVoiceprint?:boolean}
      : {sessionId:header,authMethod:undefined,urlLength:payload.length,asrCredits:undefined,transcriptCredits:undefined,waitForVoiceprint:undefined,sourceKind:undefined};
    // Older tasks were submitted by the home link importer.
    const sourceKind = savedSource === undefined || savedSource === 'link' ? assetSources.home : savedSource;
    if (!isLinkSource(sourceKind)) return engine.fail(attempt,'LINK_INPUT_UNAVAILABLE',false);
    const url = payload.slice(0,urlLength);
    const thoughts = payload.slice(urlLength);
    // Provider metadata lookup has its own deadline. Conversion and remote ASR run on independent budgets.
    const resolveMetadata = async <T>(read:(signal:AbortSignal)=>Promise<T>) => {
      const deadline = AbortSignal.timeout(60_000);
      const signal = attempt.signal ? AbortSignal.any([attempt.signal,deadline]) : deadline;
      try {
        const result = await read(signal);
        signal.throwIfAborted();
        return result;
      } catch (error) {
        if (deadline.aborted) throw new LinkError('LINK_EXTRACTION_TIMEOUT');
        throw error;
      }
    };
    try {
      const run = linkResolutionRun(this.assets,attempt,transcriptCredits ?? asrCredits ?? 0);
      const body = this.media
        ? await this.media.step(attempt,part => resolveMetadata(signal => this.extractor.resolve(url,signal,part,run)),asrCredits,waitForVoiceprint === true)
        : await resolveMetadata(signal => this.extractor.extract(url,signal,run));
      if (!body || attempt.signal?.aborted) return false;
      const scope = {userId:task.user_id,sessionId,authMethod,traceId:task.trace_id};
      return await engine.finish(attempt,hash(body.markdown),Buffer.byteLength(body.markdown),async tx => {
        const asset = await this.assets.saveExtractedLink(tx,scope,sourceKind,url,body);
        const outlineTaskId = await enqueueLinkOutline(tx,scope,asset,thoughts);
        if (body.platform==='wechat_channels') await tx.query('UPDATE tasks SET external_reference=NULL WHERE id=$1 AND external_reference IS NOT NULL',[task.id]);
        await tx.query(`INSERT INTO content_jobs
          (task_id,content_asset_id,content_asset_revision_id,operation,source_platform,source_content_type,outline_task_id)
          VALUES ($1,$2,$3,'import',$4,$5,$6)`,
          [task.id,asset.contentAssetId,asset.contentAssetRevisionId,body.platform,body.contentType,outlineTaskId]);
      });
    } catch (error) {
      if (attempt.signal?.aborted) return false;
      if (error instanceof LinkTranscriptPending) return parkLinkTranscript(this.assets.pool,attempt,error);
      if (error instanceof DomainError) {
        return engine.fail(attempt,error.code,['LINK_PROVIDER_UNAVAILABLE','LINK_EXTRACTION_TIMEOUT','LINK_MEDIA_PREPARATION_TIMEOUT',
          'UPLOAD_BUSY','UPLOAD_COORDINATION_UNAVAILABLE'].includes(error.code));
      }
      const code = error instanceof Error ? error.message : '';
      if (['VIDEO_DOWNLOAD_FAILED','VIDEO_DOWNLOAD_TIMEOUT','VIDEO_DOWNLOAD_INCOMPLETE','AUDIO_EXTRACTOR_UNAVAILABLE','AUDIO_OBJECT_NOT_READY'].includes(code)) {
        return engine.fail(attempt,code,true);
      }
      if (/^(?:VIDEO_DOWNLOAD_(?:ADDRESS_INVALID|URL_INVALID|TOO_LARGE|FORBIDDEN|NOT_MEDIA)|AUDIO_(?:EXTRACTION_FAILED|OBJECT_IDENTITY_MISMATCH|OUTPUT_SIZE_INVALID))$/u.test(code)) {
        return engine.fail(attempt,code,false);
      }
      throw error;
    }
  }
}
