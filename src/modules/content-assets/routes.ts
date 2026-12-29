import { assetSources, sourceKinds, sourceKindSchema, sourcePairCount, sourcesForKind, type SourceFor } from '../../contracts/asset-source.js';
import { gzip } from 'node:zlib';
import { promisify } from 'node:util';
import { acceptsGzip, compressLargeJson } from '../../http/compress-json.js';
import { registerRecorderSyncRoutes } from '../recorder-sync/routes.js';
import { ChatSource } from './chat-source.js';
import { AssetProcessingSchema } from '../funasr/recording-status.js';
import { submitLink, readLinkTask } from './link-import.js';
import type { VideoTranscriptionInput } from './video-transcription.js';
import {assetKinds, type AssetKind, AssetKindSchema,AssetKindsSchema} from '../../contracts/asset-kind.js';
import {ContentStatusSchema} from '../../contracts/content-status.js';
import { readTrustedScope } from '../identity/trusted-scope.js';
import type { FastifyInstance, FastifyRequest, FastifyReply } from 'fastify';
import { Type } from '@sinclair/typebox';
import { ErrorSchema, success } from '../../contracts/envelope.js';
import { Envelope, Id, Text, Strict } from '../identity/schemas.js';
import { DomainError } from '../identity/store.js';
import { idempotencyKey } from '../identity/routes.js';
import { ASSET_TAG_PAGE_SIZE, ContentAssetService, contentAssetPartTitles } from './service.js';
import type { StorageService } from '../storage/service.js';
import { contentAssetImageViews, contentAssetListImageViews, listThumbnailLimit, contentAssetPartImageView } from './content-asset-image-view.js';
import { ContentAssetDisplayContentSchema, contentAssetDetailView } from './content-asset-detail-view.js';
import { EDITABLE_MARKDOWN_BODY_LIMIT, EDITABLE_MARKDOWN_MAX_CHARS } from '../../lib/kb-image-markdown.js';
import { CONTENT_ASSET_PAGE_SIZE, CONTENT_ASSET_PREVIEW_LENGTH } from './content-asset-list.js';
import { ASSET_SNIPPET_LENGTH, assetMatchSources } from './content-asset-match.js';
import { withRequestCancellation } from '../../http/request-cancellation.js';
import { createBackgroundReadGate, withBackgroundRead } from '../../http/background-reads.js';
import type { WorkGate } from '../../lib/work-gate.js';
import { createGraphReadGate, createGraphTopologyReadGate } from '../asset-graph/query.js';
import type { GraphReadOutcome } from '../../plugins/metrics.js';
import { SearchQueryTiming } from '../rag/query-timing.js';
const compress = promisify(gzip);
const errors={400:ErrorSchema,401:ErrorSchema,404:ErrorSchema,409:ErrorSchema,412:ErrorSchema,429:ErrorSchema,503:ErrorSchema};
const empty=Type.Object({},Strict), fp=Type.Object({folderId:Id},Strict), contentAssetParams=Type.Object({contentAssetId:Id},Strict);
const auth=async(req:FastifyRequest,reply:FastifyReply)=>{reply.header('Cache-Control','no-store');req.authScope=readTrustedScope(req.headers,req.id);idempotencyKey(req,req.method==='GET'?'forbidden':'required');};
const scope=(req:FastifyRequest)=>{if(!req.authScope)throw new DomainError(401,'UNAUTHORIZED');return req.authScope;};
const folder=Type.Object({folderId:Id,parentFolderId:Type.Union([Id,Type.Null()]),displayName:Type.String(),normalizedName:Type.String(),state:Type.String(),currentRevisionId:Id,etag:Type.String(),contentCursor:Type.String()});
const contentAsset=Type.Any();
const createContentAssetBody = Type.Object({
 title: Text(240),
 sourceKind: sourceKindSchema,
 assetKind: Type.Optional(AssetKindSchema),
 sourceId: Type.Optional(Text(255)),
 chatSource: Type.Optional(ChatSource),
 folderId: Type.Optional(Type.Union([Id, Type.Null()])),
 parts: Type.Object({
  raw: Type.String({ maxLength: EDITABLE_MARKDOWN_MAX_CHARS, description: '正文或转写 Markdown。暂无正文时可传空字符串。' }),
  outline: Type.Optional(Type.String({ maxLength: EDITABLE_MARKDOWN_MAX_CHARS })),
  germination: Type.Optional(Type.String({ maxLength: EDITABLE_MARKDOWN_MAX_CHARS })),
 }, Strict),
 resourceRefs: Type.Optional(Type.Array(Type.Object({
  resourceId: Id,
  usage: Text(64),
  anchor: Type.Optional(Type.String({ maxLength: 200 })),
  alt: Type.Optional(Type.String({ maxLength: 500 })),
 }, Strict), {
  maxItems: 100,
  description: '随资产创建关联的附件。使用上传完成响应中的 resourceId，原始音频的 usage 填 original。',
 })),
}, Strict);
const outlineSelection = Type.Union([Type.Null(), Type.Object({
 runId: Id, itemKey: Type.String(), templateVersion: Type.Integer(), sourceRevision: Id,
}, Strict)]);
const insightStatus = Type.Union([
 Type.Literal('idle'), Type.Literal('processing'), Type.Literal('succeeded'), Type.Literal('failed'),
], { description: '一次性深度洞察状态。已有正文或曾成功保存均为 succeeded。' });
const insightResponse = Envelope(Type.Object({insightStatus,taskId:Type.Optional(Id)},Strict));
export const assetGraphPath = '/api/v1/asset-graph';
const assetGraphResponse = Envelope(Type.Object({
  scope: Type.Union([Type.Literal('overview'), Type.Literal('focus')]),
  relatedAssetCount: Type.Optional(Type.Integer({minimum:0,description:'关联首屏中该资产的可见关联资产总数，双向去重，不含自身。'})),
  nodes: Type.Array(Type.Object({assetId:Id, title:Type.String(), kind:AssetKindSchema, createdAt:Type.String()},Strict),{maxItems:100}),
  edges: Type.Array(Type.Object({sourceId:Id,targetId:Id,displayPriority:Type.Integer({minimum:1,maximum:3})},Strict),{maxItems:200}),
  hasMore: Type.Boolean(), nextCursor: Type.Union([Type.String(),Type.Null()]),
  nodesTruncated: Type.Boolean(), edgesTruncated: Type.Boolean(),
},Strict));
const imageUrl = Type.String({format:'uri',pattern:'^https://'});
const filterIcon = Type.String({ description: 'AppConfig 图标地址，取不到时返回空字符串。' });
const assetKindFilters = Type.Array(Type.Object({
 kind: AssetKindSchema,
 label: Type.String({ minLength: 1, description: '筛选项的中文显示名称。' }),
 icon_url: filterIcon,
}, Strict), {
 minItems: assetKinds.length,
 maxItems: assetKinds.length,
 uniqueItems: true,
 description: '每页按 image、file、audio、link、creative 返回全部类型，图标取自 home_asset_filter。',
});
const sourceKindsSchema = Type.Array(Type.Object({
 source: sourceKindSchema,
 label: Type.String({ minLength: 1, description: '来源的中文显示名称。' }),
 icon_url: filterIcon,
 kind: Type.Array(AssetKindSchema, { minItems: 1, maxItems: assetKinds.length, uniqueItems: true,
  description: '该来源支持的资产类型，供客户端排除不匹配的筛选项。' }),
}, Strict), {
 minItems: sourceKinds.length,
 maxItems: sourceKinds.length,
 uniqueItems: true,
 description: '每页返回全部六种来源，图标取自 asset_source_filter。',
});
const linkSubtitle = Type.String({ minLength: 1, maxLength: 240, description: '识别链接时保存的原文卡片标题。' });
const contentAssetDetail=Type.Object({
 rawPartRevisionId: Type.String({description:'当前原文版本，生成纲要时用作 sourceRevision。'}),
 iconUrl: Type.Optional(imageUrl),
 subtitle: Type.Optional(linkSubtitle),
 durationMs: Type.Optional(Type.String({ pattern: '^(?:0|[1-9][0-9]*)?$', description: '音频资产返回毫秒整数字符串，时长未知时返回空字符串。' })),
 outlineSelection: Type.Optional(outlineSelection),
 parts: Type.Array(Type.Object({
  part: Type.String({ description: '部分的稳定标识，在同一资产内唯一。' }),
  title: Type.String({ description: '分栏展示名称。outline 返回当前已保存纲要在生成时的模板名称，未关联模板时返回「纲要」。' }),
 }, Strict), { description: '按展示顺序返回分栏标识和名称。图片资产仅返回 raw 和 germination，详情中省略 outlineSelection。' }),
 ocrStatus:Type.Optional(Type.Union([Type.Literal('processing'),Type.Literal('succeeded'),Type.Literal('no_text'),Type.Literal('failed')],
  {description:'图片解读进度。succeeded 表示正文已写回，no_text 适用于历史单图 OCR 结果。'})),
 processing:Type.Optional(AssetProcessingSchema),assetKind:AssetKindSchema,contentStatus:ContentStatusSchema,content:Type.Union([ContentAssetDisplayContentSchema,Type.Null()]),
},{additionalProperties:true});
const decimalCount = Type.String({pattern:'^(0|[1-9][0-9]*)$'});
const assetMatchSchema = Type.Object({
 source: Type.Union(assetMatchSources.map(source => Type.Literal(source))),
 snippet: Type.String({minLength:1, maxLength:ASSET_SNIPPET_LENGTH, description:'包含命中文本的纯文本片段。'}),
 highlights: Type.Array(Type.Object({
  start: Type.Integer({minimum:0}), end: Type.Integer({minimum:1}),
 }, Strict), {minItems:1, description:'相对于 snippet 的 UTF-16 下标，包含 start，不包含 end。'}),
}, {...Strict, description:'仅 keyword 查询返回。多处命中时优先展示标题、标签、正文、原文件名中的第一处。'});
const contentAssetListItem=Type.Object({
 match:Type.Optional(assetMatchSchema),
 tags:Type.Array(Type.Object({displayName:Type.String()},Strict)),
 wordCount:decimalCount, imageCount:Type.Optional(decimalCount), durationMs:Type.Optional(decimalCount),
 thumbnails:Type.Array(Type.Object({url:imageUrl},Strict), { maxItems: listThumbnailLimit, description: '按原图顺序返回前两张可用缩略图。imageCount 为原图总数。' }),
 iconUrl:Type.Union([imageUrl, Type.Null()]), subtitle:Type.Union([linkSubtitle, Type.Null()]),
 originalResourceId:Type.Optional(Id),processing:Type.Optional(AssetProcessingSchema),contentAssetId:Id,
 folderId:Type.Union([Id,Type.Null()]),title:Type.String(),state:Type.Literal('active'),contentAssetRevisionId:Id,
 etag:Type.String(),contentCursor:Type.String(),assetKind:AssetKindSchema,contentStatus:ContentStatusSchema,
 sourceKind:Type.String(),sourceRef:Type.Union([Type.Object({kind:Type.String(),id:Type.String()},Strict),Type.Null()]),
 createdAt:Type.String({format:'date-time'}),updatedAt:Type.String({format:'date-time'}),preview:Type.String({maxLength:CONTENT_ASSET_PREVIEW_LENGTH}),
},Strict);
const tag=Type.Object({tagId:Id,displayName:Type.String(),normalizedName:Type.String(),source:Type.Union([Type.Literal('manual'),Type.Literal('extracted')])},Strict);
const partFields = {
 contentAssetId: Id, part: Type.String(), etag: Type.String(), partRevisionId: Type.String(),
 contentMarkdown: Type.String(), contentSha256: Type.String({pattern:'^[a-f0-9]{64}$'}),
};
const partView = Type.Union([
 Type.Object({...partFields,part:Type.Literal('raw')},Strict),
 Type.Object({
  ...partFields,part:Type.Union([Type.Literal('outline'),Type.Literal('germination')]),title:Type.String(),
  status:Type.Union(['idle','pending','processing','ready','failed','skipped'].map(status=>Type.Literal(status))),
  taskId:Type.Union([Id,Type.Null()]),
  error:Type.Union([Type.Null(),Type.Object({code:Type.String(),message:Type.String(),retryable:Type.Boolean()},Strict)]),
 },Strict),
]);
const tagView=Type.Object({contentAssetId:Id,tags:Type.Array(tag),tagSetVersion:Type.Integer(),tagEtag:Type.String(),manualOverride:Type.Boolean(),suggestions:Type.Array(Type.Unknown(),{maxItems:0}),contentAssetEtag:Type.String(),processingStatus:Type.String(),extraction:Type.Null()},Strict);
export function registerContentAssetRoutes(app:FastifyInstance,contentAssets:ContentAssetService,storage:StorageService,
 backgroundReads:WorkGate=createBackgroundReadGate(contentAssets.pool?.options?.max??contentAssets.config?.poolMax??5)){const guard=auth;
 const poolMax=contentAssets.pool?.options?.max??contentAssets.config?.poolMax??5;
 const graphReads=createGraphReadGate(poolMax);
 const topologyReads=createGraphTopologyReadGate(poolMax,graphReads);
 const graphAssetsResponse=Envelope(Type.Array(Type.Object({
  assetId:Id,title:Type.String(),kind:AssetKindSchema,createdAt:Type.String(),
 },Strict),{maxItems:100}));
 app.get(assetGraphPath,{preHandler:guard,onSend:compressLargeJson,schema:{querystring:Type.Object({focusAssetId:Type.Optional(Id),
  cursor:Type.Optional(Type.String({maxLength:512})),
  view:Type.Optional(Type.Union([Type.Literal('topology'),Type.Literal('assets')])),
  ids:Type.Optional(Type.String({maxLength:3700})),q:Type.Optional(Type.String({maxLength:240})),
 },Strict),response:{200:{content:{'application/json':{schema:Type.Union([assetGraphResponse,graphAssetsResponse])},
  'application/octet-stream':{schema:Type.String({format:'binary'})}}},...errors}}},
  async (req,reply)=>withRequestCancellation(reply,async signal=>{
   const input=req.query as {focusAssetId?:string;cursor?:string;view?:'topology'|'assets';ids?:string;q?:string},caller=scope(req);
   const sphere = req.headers.accept?.includes('profile="sphere"') ?? false;
   if(input.view && (input.focusAssetId!==undefined || input.cursor!==undefined))
    throw new DomainError(400,'ASSET_GRAPH_QUERY_INVALID');
   if(input.view==='topology'){
    if(input.ids!==undefined || input.q!==undefined)throw new DomainError(400,'ASSET_GRAPH_QUERY_INVALID');
    const started=performance.now();
    let outcome:GraphReadOutcome='success';
    try{
     return await topologyReads(caller.userId,signal,async()=>{
      const buffer=await contentAssets.assetGraphTopology(caller,signal,sphere,
       seconds=>app.metrics?.recordGraphConnectionWait('topology',seconds));
      reply.type('application/octet-stream').header('Vary','Accept, Accept-Encoding');
      if(acceptsGzip(req.headers['accept-encoding'])&&buffer.length>=32768){
       const compressed=await compress(buffer,{level:1});
       signal.throwIfAborted();
       return reply.header('Content-Encoding','gzip').send(compressed);
      }
      return reply.send(buffer);
     });
    }catch(error){
     outcome=signal.aborted?'cancelled':error instanceof DomainError&&error.code==='ASSET_GRAPH_BUSY'?'busy':'failure';
     if(error instanceof DomainError&&error.statusCode===503)reply.header('Retry-After','1');
     throw error;
    }finally{
     try{app.metrics?.recordGraphRead('topology',outcome,(performance.now()-started)/1000);}catch{/* Diagnostics must not affect the response. */}
    }
   }
   if(input.view==='assets'){
    const rows=await graphReads(caller.userId,signal,()=>contentAssets.assetGraphAssets(caller,input,signal));
    return success(rows,req.id);
   }
   if(input.ids!==undefined || input.q!==undefined)throw new DomainError(400,'ASSET_GRAPH_QUERY_INVALID');
   const view=input.focusAssetId?'focus':'overview',started=performance.now();
   let outcome:GraphReadOutcome='success';
   try{
    const result=await graphReads(caller.userId,signal,()=>contentAssets.assetGraph(caller,sphere ? {...input,sphere} : input,signal,
     seconds=>app.metrics?.recordGraphConnectionWait(view,seconds)));
    return success(result,req.id);
   }catch(error){
    outcome=signal.aborted?'cancelled':error instanceof DomainError&&error.code==='ASSET_GRAPH_BUSY'?'busy':'failure';
    if(error instanceof DomainError&&error.statusCode===503)reply.header('Retry-After','1');
    throw error;
   }finally{
    try{app.metrics?.recordGraphRead(view,outcome,(performance.now()-started)/1000);}catch{/* Diagnostics must not affect the response. */}
   }
  }));
 registerRecorderSyncRoutes(app,contentAssets);
 app.post<{Body:VideoTranscriptionInput}>('/api/v1/video-transcriptions',{
  preHandler:guard,
  schema:{description:'提交已上传的视频并生成音频资产。需要幂等键，可通过资产详情查看进度。',
   querystring:empty,body:Type.Object({sourceKind:Type.Literal(assetSources.home),videoResourceId:Id,title:Type.Optional(Text(240)),folderId:Type.Optional(Type.Union([Id,Type.Null()]))},Strict),
   response:{202:Envelope(Type.Object({contentAssetId:Id,taskId:Id},Strict)),413:ErrorSchema,...errors}},
 },async(req,reply)=>{
  const receipt=await contentAssets.submitVideoTranscription(scope(req),req.body,idempotencyKey(req,'required')!);
  return reply.code(202).send(success(receipt,req.id));
 });
 app.put<{Params:{contentAssetId:string};Body:{runId:string}}>('/api/v1/content-assets/:contentAssetId/outline-selection',{
  preHandler:guard,
  schema:{
   description:'采用当前原文版本的已成功纲要。需携带资产 If-Match 和 X-Idempotency-Key。',
   params:contentAssetParams,querystring:empty,body:Type.Object({runId:Id},Strict),
   response:{200:Envelope(Type.Object({outlineSelection},{additionalProperties:true})),...errors},
  },
 },async req=>{
  const asset = await contentAssets.selectOutline(scope(req),req.params.contentAssetId,req.body.runId,
   String(req.headers['if-match']??''),idempotencyKey(req,'required')!);
  return success(await contentAssetView(req,asset),req.id);
 });
 app.post<{Body:{url:string;thoughts?:string;sourceKind:SourceFor<'link'>}}>('/api/v1/link-extractions',{
  preHandler:guard,schema:{body:Type.Object({sourceKind:Type.String({enum:sourcesForKind('link')}),url:Type.String({minLength:1,maxLength:4096}),thoughts:Type.Optional(Type.String({maxLength:1000,description:'AI 提取要求；留空自动生成智能纲要。'}))},Strict),querystring:empty,
   response:{202:Envelope(Type.Object({taskId:Id},Strict)),...errors}},
 },async(req,reply)=>{
  const receipt=await submitLink(contentAssets,scope(req),idempotencyKey(req,'required')!,req.body);
  return reply.code(202).send(success(receipt,req.id));
 });
 app.get<{Params:{taskId:string}}>('/api/v1/link-extractions/:taskId',{
  preHandler:guard,schema:{params:Type.Object({taskId:Id},Strict),querystring:empty,
   response:{200:Envelope(Type.Object({
    taskId:Id,state:Type.String(),
    result:Type.Optional(Type.Object({title:Type.String(),platform:Type.String(),contentType:Type.String(),markdown:Type.String(),contentAssetId:Id,
      outline:Type.Optional(Type.Object({taskId:Id,state:Type.String(),markdown:Type.Optional(Type.String()),
       error:Type.Optional(Type.Object({code:Type.String(),retryable:Type.Boolean()},Strict))},Strict))},Strict)),
    error:Type.Optional(Type.Object({code:Type.String(),userMessage:Type.String(),retryable:Type.Boolean()},Strict)),
   },Strict)),...errors}},
 },async req=>success(await readLinkTask(contentAssets.pool,storage,scope(req),req.params.taskId),req.id));
 const contentAssetView=async<T extends Awaited<ReturnType<ContentAssetService['createContentAsset']>>>(req:FastifyRequest,value:T)=>(await contentAssetImageViews(storage,scope(req),[value]))[0]!;
 app.get('/api/v1/folders',{preHandler:guard,schema:{querystring:empty,response:{200:Envelope(Type.Object({folders:Type.Array(folder)})),...errors}}},async req=>success(await contentAssets.listFolders(scope(req)),req.id));
 app.post('/api/v1/folders',{preHandler:guard,schema:{body:Type.Object({displayName:Text(120),parentFolderId:Type.Optional(Type.Union([Id,Type.Null()]))},Strict),querystring:empty,response:{200:Envelope(folder),...errors}}},async req=>{const b=req.body as {displayName:string;parentFolderId?:string|null};return success(await contentAssets.createFolder(scope(req),b,idempotencyKey(req,'required')!),req.id);});
 app.get('/api/v1/folders/:folderId',{preHandler:guard,schema:{params:fp,querystring:empty,response:{200:Envelope(folder),...errors}}},async req=>success(await contentAssets.getFolder(scope(req),(req.params as {folderId:string}).folderId),req.id));
 for(const op of ['update','move'] as const){const url=op==='update'?'/api/v1/folders/:folderId':'/api/v1/folders/:folderId/move';app[op==='update'?'patch':'post'](url,{preHandler:guard,schema:{params:fp,body:op==='update'?Type.Object({displayName:Text(120)},Strict):Type.Object({parentFolderId:Type.Union([Id,Type.Null()])},Strict),querystring:empty,response:{200:Type.Any(),...errors}}},async req=>{const p=req.params as {folderId:string};const b=req.body as {displayName?:string;parentFolderId?:string|null};const etag=String(req.headers['if-match']??'');return success(op==='update'?await contentAssets.updateFolder(scope(req),p.folderId,b.displayName!,etag,idempotencyKey(req,'required')!):await contentAssets.moveFolder(scope(req),p.folderId,b.parentFolderId??null,etag,idempotencyKey(req,'required')!),req.id);});}
 for(const action of ['delete','restore'] as const)app[action==='delete'?'delete':'post'](`/api/v1/folders/:folderId${action==='restore'?'/restore':''}`,{preHandler:guard,schema:{params:fp,body:empty,querystring:empty,response:{200:Type.Any(),...errors}}},async req=>{const p=req.params as {folderId:string};return success(await contentAssets.deleteFolder(scope(req),p.folderId,String(req.headers['if-match']??''),idempotencyKey(req,'required')!,action==='restore'),req.id);});
 app.get<{Querystring: {cursor?: string; assetKind?: AssetKind[]; sourceKind?: string[]; bindingId?:string; name?:string; keyword?:string; contentAssetId?:string[]}}>('/api/v1/content-assets', {
  preHandler: guard,
  onSend: compressLargeJson,
  schema: {
   description: '按创建时间和资产 ID 倒序读取资产卡片，也可按 ID 批量更新已有卡片。',
   querystring: Type.Object({
    bindingId: Type.Optional(Id),
    cursor: Type.Optional(Type.String({minLength: 1, maxLength: 512})),
    contentAssetId: Type.Optional(Type.Array(Id, {minItems:1,maxItems:CONTENT_ASSET_PAGE_SIZE,
     description:'重复传入待更新的资产 ID。只返回本人有效且符合筛选的资产，不能与游标同时使用。'})),
    assetKind: Type.Optional(Type.Array(AssetKindSchema, {minItems: 1, maxItems: sourcePairCount,
     description: '多选时重复传 assetKind。与 sourceKind 同传时按位置一一配对，保留重复类型。'})),
    sourceKind: Type.Optional(Type.Array(sourceKindSchema, {minItems: 1, maxItems: sourcePairCount,
     description: '单独传时匹配任一来源。与 assetKind 同传时数量须相同，匹配任一完整的类型和来源组合。'})),
    name: Type.Optional(Text(100)),
    keyword: Type.Optional(Type.String({minLength: 1, maxLength: 100, pattern: '^(?=[^\\u0000]*$)\\s*\\S',
     description: '匹配标题、原文件名、正文或标签，返回 match。已索引文件正文按分词匹配，其余按字面匹配，忽略大小写。'})),
   }, Strict),
   response: {200: Envelope(Type.Object({
    items: Type.Array(contentAssetListItem, {maxItems: CONTENT_ASSET_PAGE_SIZE}),
    nextCursor: Type.Union([Type.String(), Type.Null()]),
    assetKinds: assetKindFilters,
    sourceKinds: sourceKindsSchema,
   }, Strict)), ...errors},
  },
 }, async (req, reply) => {
  const owner = scope(req);
  const {cursor, assetKind, bindingId, name, keyword, contentAssetId, sourceKind} = req.query;
  if ((name !== undefined && keyword !== undefined) || (cursor !== undefined && contentAssetId !== undefined)) throw new DomainError(400, 'BAD_REQUEST');
  const read = async () => {
   const page = await contentAssets.listContentAssets(owner, cursor, assetKind, bindingId, name, keyword, contentAssetId, sourceKind);
   return success({
    ...page,
    items: await contentAssetListImageViews(storage, owner, page.items),
   }, req.id);
  };
  return contentAssetId===undefined ? read()
    : withBackgroundRead(backgroundReads,owner.userId,reply,'BACKGROUND_READ_BUSY',read);
 });
 app.post('/api/v1/content-asset-imports',{bodyLimit:EDITABLE_MARKDOWN_BODY_LIMIT,preHandler:guard,schema:{body:Type.Object({sourceKind:Type.String({enum:sourcesForKind('file')}),title:Text(240),mimeType:Type.Union([Type.Literal('text/plain'),Type.Literal('text/markdown')]),content:Type.String({minLength:1,maxLength:EDITABLE_MARKDOWN_MAX_CHARS}),folderId:Type.Optional(Type.Union([Id,Type.Null()])),sourceUrl:Type.Optional(Type.String({maxLength:2048})),resourceRefs:Type.Optional(Type.Array(Type.Object({resourceId:Id,usage:Text(64)},Strict),{maxItems:100}))},Strict),querystring:empty,response:{200:Type.Any(),...errors}}},async req=>{const result=await contentAssets.importContentAsset(scope(req),req.body as Parameters<ContentAssetService['importContentAsset']>[1],idempotencyKey(req,'required')!);return success({...result,contentAsset:await contentAssetView(req,result.contentAsset)},req.id);});
 app.post<{Body:Parameters<ContentAssetService['createContentAsset']>[1]}>('/api/v1/content-assets',{
  bodyLimit:EDITABLE_MARKDOWN_BODY_LIMIT,preHandler:guard,
  preValidation:async req=>{
   const source=req.body?.chatSource;
   if(source!==undefined && (typeof source?.threadId!=='string'||typeof source?.messageId!=='string'))
    throw new DomainError(400,'CHAT_SOURCE_INVALID');
  },
  schema:{body:createContentAssetBody,querystring:empty,response:{200:Envelope(contentAsset),...errors}},
 },async req=>success(await contentAssetView(req,await contentAssets.createContentAsset(
   scope(req),req.body,idempotencyKey(req,'required')!)),req.id));
 app.post<{Params:{contentAssetId:string}}>('/api/v1/content-assets/:contentAssetId/insight',{
  preHandler:guard, bodyLimit:1024,
  schema:{params:contentAssetParams,querystring:empty,
    description:'洞察一下。读取当前资产文字及原图作为输入，请求无正文或为空对象，需要幂等键。成功后直接保存到 germination。',
    response:{200:insightResponse,202:insightResponse,422:ErrorSchema,...errors}},
 },async (req,reply)=>{
  if (req.body !== undefined && (!req.body || typeof req.body!=='object' || Array.isArray(req.body) || Object.keys(req.body).length))
   throw new DomainError(400,'INSIGHT_INPUT_INVALID');
  const result=await contentAssets.startInsight(scope(req),req.params.contentAssetId,idempotencyKey(req,'required')!);
  return reply.code(result.insightStatus==='processing'?202:200).send(success(result,req.id));
 });
 app.get<{Params:{contentAssetId:string};Querystring:{revisionId?:string}}>('/api/v1/content-assets/:contentAssetId',{
  preHandler:guard,onSend:compressLargeJson,schema:{params:contentAssetParams,querystring:Type.Object({revisionId:Type.Optional(Type.String())},Strict),response:{200:Envelope(contentAssetDetail),...errors}},
 },async req=>{
  const owner=scope(req);
  const {audioTranscript,linkPlatform,outlineTemplateTitle,...asset}=await contentAssets.getContentAsset(owner,req.params.contentAssetId,req.query.revisionId,'raw');
  const view=await contentAssetView(req,asset);
  const showOutline = view.assetKind !== 'image';
  const titles = { ...contentAssetPartTitles, outline: outlineTemplateTitle ?? contentAssetPartTitles.outline };
  const parts = Object.entries(titles)
   .filter(([part]) => showOutline || part !== 'outline')
   .map(([part, title]) => ({ part, title }));
  const display = await contentAssetDetailView(storage,owner,view,audioTranscript,linkPlatform);
  const { outlineSelection: selection, ...detail } = view;
  return success({
   ...detail,
   ...(showOutline && { outlineSelection: selection }),
   rawPartRevisionId: asset.parts.raw!.partRevisionId,
   parts,
   ...display,
  },req.id);
 });
 app.patch('/api/v1/content-assets/:contentAssetId',{bodyLimit:EDITABLE_MARKDOWN_BODY_LIMIT,preHandler:guard,schema:{params:contentAssetParams,body:Type.Object({title:Type.Optional(Text(240)),folderId:Type.Optional(Type.Union([Id,Type.Null()])),parts:Type.Optional(Type.Record(Type.String(),Type.String({maxLength:EDITABLE_MARKDOWN_MAX_CHARS}))),resourceRefs:Type.Optional(Type.Array(Type.Object({resourceId:Id,usage:Text(64),anchor:Type.Optional(Type.String()),alt:Type.Optional(Type.String())},{additionalProperties:false})) )},Strict),querystring:empty,response:{200:Envelope(contentAsset),...errors}}},async req=>{const p=req.params as {contentAssetId:string};return success(await contentAssetView(req,await contentAssets.updateContentAsset(scope(req),p.contentAssetId,req.body as Record<string, unknown>,String(req.headers['if-match']??''),idempotencyKey(req,'required')!)),req.id);});
 app.delete('/api/v1/content-assets/:contentAssetId',{preHandler:guard,schema:{params:contentAssetParams,body:Type.Object({},Strict),querystring:empty,response:{200:Type.Any(),...errors}}},async req=>{const p=req.params as {contentAssetId:string};return success(await contentAssets.deleteContentAsset(scope(req),p.contentAssetId,String(req.headers['if-match']??''),idempotencyKey(req,'required')!),req.id);});
 app.post('/api/v1/content-assets/:contentAssetId/restore',{preHandler:guard,schema:{params:contentAssetParams,body:Type.Object({},Strict),querystring:empty,response:{200:Envelope(Type.Any()),...errors}}},async req=>{const p=req.params as {contentAssetId:string};return success(await contentAssets.deleteContentAsset(scope(req),p.contentAssetId,String(req.headers['if-match']??''),idempotencyKey(req,'required')!,true),req.id);});
 app.put<{Params:{contentAssetId:string};Body:{contentMarkdown:string}}>('/api/v1/content-assets/:contentAssetId/parts/germination',{
  bodyLimit:EDITABLE_MARKDOWN_BODY_LIMIT,preHandler:guard,
  schema:{params:contentAssetParams,body:Type.Object({contentMarkdown:Type.String({maxLength:EDITABLE_MARKDOWN_MAX_CHARS})},Strict),querystring:empty,response:{200:Envelope(contentAsset),...errors}},
 },async req=>{
  const updated=await contentAssets.updateContentAsset(scope(req),req.params.contentAssetId,
   {parts:{germination:req.body.contentMarkdown}},String(req.headers['if-match']??''),idempotencyKey(req,'required')!);
  return success(await contentAssetView(req,updated),req.id);
 });
 app.post('/api/v1/content-assets/batch-move',{preHandler:guard,schema:{body:Type.Object({folderId:Type.Union([Id,Type.Null()]),contentAssets:Type.Array(Type.Object({contentAssetId:Id,etag:Text(200)},Strict),{minItems:1,maxItems:100})},Strict),querystring:empty,response:{200:Type.Any(),...errors}}},async req=>{const b=req.body as {folderId:string|null;contentAssets:Array<{contentAssetId:string;etag:string}>};return success(await contentAssets.moveContentAssets(scope(req),b.folderId,b.contentAssets,idempotencyKey(req,'required')!),req.id);});
 app.get('/api/v1/content-assets/:contentAssetId/parts/:part',{preHandler:guard,schema:{params:Type.Object({contentAssetId:Id,part:Type.String()},Strict),querystring:empty,response:{200:Envelope(partView),...errors}}},async req=>{const p=req.params as {contentAssetId:string;part:string};return success(await contentAssetPartImageView(storage,scope(req),await contentAssets.contentAssetPart(scope(req),p.contentAssetId,p.part)),req.id);});
 app.post('/api/v1/content-assets/search',{preHandler:guard,schema:{body:Type.Object({query:Text(200),mode:Type.Optional(Type.String()),tagIds:Type.Optional(Type.Array(Id,{maxItems:20})),sourceKinds:Type.Optional(Type.Array(sourceKindSchema,{maxItems:20})),assetKinds:Type.Optional(AssetKindsSchema),timeField:Type.Optional(Type.Union([Type.Literal('created_at'),Type.Literal('updated_at')])),ownerKinds:Type.Optional(Type.Array(Type.String())),contentAssetParts:Type.Optional(Type.Array(Type.String())),folderIds:Type.Optional(Type.Array(Id)),contentAssetTypeIds:Type.Optional(Type.Array(Id)),from:Type.Optional(Type.String()),to:Type.Optional(Type.String()),limit:Type.Optional(Type.Integer({minimum:1,maximum:30}))},Strict),querystring:empty,response:{200:Type.Any(),...errors}}},async(req,reply)=>{
  const timing=new SearchQueryTiming();
  let statusCode=200;
  try{
   const result=await withRequestCancellation(reply,signal=>contentAssets.search(scope(req),req.body as Parameters<ContentAssetService['search']>[1],signal,timing));
   return success(result,req.id);
  }catch(error){statusCode=error instanceof DomainError?error.statusCode:500;throw error;}
  finally{
   timing.record(req.server.metrics,'content_asset',statusCode);
   req.log.info({event:'rag.query.finished',entry:'content_asset_search',sourceType:'content_asset',statusCode,...timing.snapshot()},'RAG query finished');
  }
 });
 app.get<{Querystring: {cursor?: string}}>('/api/v1/asset-tags', {
  preHandler: guard,
  schema: {
   querystring: Type.Object({cursor: Type.Optional(Type.String({minLength: 1, maxLength: 24, pattern: '^[^\\u0000]+$'}))}, Strict),
   response: {200: Envelope(Type.Object({
    items: Type.Array(Type.Object({tagId: Id, displayName: Type.String(), normalizedName: Type.String()}, Strict), {maxItems: ASSET_TAG_PAGE_SIZE}),
    nextCursor: Type.Union([Type.String(), Type.Null()]),
   }, Strict)), ...errors},
  },
 }, async req => success(await contentAssets.listAssetTags(scope(req), req.query.cursor), req.id));
 app.get('/api/v1/content-assets/:contentAssetId/tags',{preHandler:guard,schema:{params:contentAssetParams,querystring:empty,response:{200:Envelope(tagView),...errors}}},async (req,reply)=>{reply.header('Cache-Control','no-store');const p=req.params as {contentAssetId:string};return success(await contentAssets.contentAssetTags(scope(req),p.contentAssetId),req.id);});
 app.put('/api/v1/content-assets/:contentAssetId/tags',{preHandler:guard,schema:{params:contentAssetParams,body:Type.Object({tags:Type.Array(Type.Object({name:Text(24)},Strict),{maxItems:20})},Strict),querystring:empty,response:{200:Envelope(tagView),...errors}}},async req=>{const p=req.params as {contentAssetId:string};const b=req.body as {tags:Array<{name:string}>};return success(await contentAssets.replaceContentAssetTags(scope(req),p.contentAssetId,b.tags.map(x=>x.name),String(req.headers['if-match']??''),idempotencyKey(req,'required')!),req.id);});
 app.post('/api/v1/content-assets/:contentAssetId/tags',{preHandler:guard,schema:{params:contentAssetParams,body:Type.Object({name:Text(24)},Strict),querystring:empty,response:{200:Envelope(tagView),...errors}}},async req=>{const p=req.params as {contentAssetId:string};return success(await contentAssets.addContentAssetTag(scope(req),p.contentAssetId,(req.body as {name:string}).name,String(req.headers['if-match']??''),idempotencyKey(req,'required')!),req.id);});
 app.delete('/api/v1/content-assets/:contentAssetId/tags/:tagId',{preHandler:guard,schema:{params:Type.Object({contentAssetId:Id,tagId:Id},Strict),body:Type.Object({},Strict),querystring:empty,response:{200:Envelope(tagView),...errors}}},async req=>{const p=req.params as {contentAssetId:string;tagId:string};return success(await contentAssets.removeContentAssetTag(scope(req),p.contentAssetId,p.tagId,String(req.headers['if-match']??''),idempotencyKey(req,'required')!),req.id);});
 app.patch('/api/v1/content-assets/:contentAssetId/tags/:tagId',{preHandler:guard,schema:{params:Type.Object({contentAssetId:Id,tagId:Id},Strict),body:Type.Object({name:Text(24)},Strict),querystring:empty,response:{200:Envelope(tagView),...errors}}},async req=>{const p=req.params as {contentAssetId:string;tagId:string};return success(await contentAssets.renameContentAssetTag(scope(req),p.contentAssetId,p.tagId,(req.body as {name:string}).name,String(req.headers['if-match']??''),idempotencyKey(req,'required')!),req.id);});
 app.get('/api/v1/content-navigation/:map',{preHandler:guard,schema:{params:Type.Object({map:Type.String()},Strict),querystring:Type.Object({tagId:Type.Optional(Id),contentAssetId:Type.Optional(Id),cursor:Type.Optional(Type.String({maxLength:1024})),maxNodes:Type.Optional(Type.Integer({minimum:1,maximum:100})),maxEdges:Type.Optional(Type.Integer({minimum:1,maximum:200}))},Strict),response:{200:Type.Any(),...errors}}},async (req,reply)=>{reply.header('Cache-Control','no-store');const p=req.params as {map:string};return success(await contentAssets.navigation(scope(req),p.map,req.query as {tagId?:string;contentAssetId?:string;cursor?:string;maxNodes?:number;maxEdges?:number}),req.id);});
 app.post('/api/v1/content-assets/:contentAssetId/relations',{preHandler:guard,schema:{params:contentAssetParams,body:Type.Object({targetContentAssetId:Id,relationType:Text(32),rationale:Type.String({maxLength:1000})},Strict),querystring:empty,response:{200:Type.Any(),...errors}}},async req=>{const p=req.params as {contentAssetId:string};return success(await contentAssets.createContentAssetRelation(scope(req),p.contentAssetId,req.body as {targetContentAssetId:string;relationType:string;rationale:string},idempotencyKey(req,'required')!),req.id);});
 app.delete('/api/v1/content-asset-relations/:relationId',{preHandler:guard,schema:{params:Type.Object({relationId:Id},Strict),querystring:empty,response:{200:Type.Any(),...errors}}},async req=>{const p=req.params as {relationId:string};return success(await contentAssets.deleteContentAssetRelation(scope(req),p.relationId,String(req.headers['if-match']??''),idempotencyKey(req,'required')!),req.id);});
 app.get('/api/v1/content-assets/:contentAssetId/relations',{preHandler:guard,schema:{params:contentAssetParams,querystring:empty,response:{200:Type.Any(),...errors}}},async req=>{const p=req.params as {contentAssetId:string};return success(await contentAssets.contentAssetRelations(scope(req),p.contentAssetId),req.id);});
}
