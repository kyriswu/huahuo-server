import { advanceTitleAfterAutoOutline, enqueueAssetTitle } from './title-generation.js';
import { plainText } from '../../lib/link-extraction/index.js';
import { kbImages, kbImageTag } from '../../lib/kb-images.js';
import { enqueueInitialOutline } from '../funasr/recording-outline.js';
import { enqueueImageInterpretation, fileOriginal, readImageOcrStatus, uploadedNoteImages, type FileExtractionInput } from './file-extraction.js';
import { imageNoteMarkdown } from './image-note-markdown.js';
import { acceptsGraphOutline, markGraphSource } from './graph-source.js';
import { CONTENT_ASSET_PART_MAX_CHARS, documentImportSql, isDocumentImport } from './file-formats.js';
import { chatTextPrefixSql, chatTextReceipt, type ChatTextPrefix } from '../../lib/chat-text.js';
import { chatImageSource } from '../ai-templates/asset-source.js';
import { readPhotoGallery } from './photo-gallery.js';
import { advanceContentAssetMetadataRevision, advanceContentCursor, contentAssetEtag as etag } from './content-cursor.js';
import { enqueueVideoPreparation, preserveVideoRefs, requireVideoResource, videoAdmission, videoAssetTitle, type VideoTranscriptionInput } from './video-transcription.js';
import { originalAudioResource, readAudioDuration } from './original-audio.js';
import { checkInsightInput, enqueueInsight, type InsightInput } from './insight.js';
import { enqueueRecordingTranscription } from '../funasr/recording-transcription.js';
import { requireActiveRecorderBinding, requireActiveRecorderByDevice } from '../recorder-bindings/service.js';
import { assertRecordingDuration, listArchivedRecordings, RECORDER_SOURCE_KIND, recordingArchiveStatus, recordingSourceId } from '../recorder-sync/source.js';
import { readRecordingProcessing } from '../funasr/recording-status.js';
import type { LinkExtractor } from '../../lib/link-extraction/index.js';
import { assetSources, type AssetSource, type SourceFor } from '../../contracts/asset-source.js';
import { chatSourceId, chatSourcePrefix, type ChatSource, type MessageAssetsQuery } from './chat-source.js';
import { verifyHuoxReply } from '../chat/agent.js';
import type { NewsFeed } from '../news-feed/service.js';
import { maxArticleId } from '../external-world/material.js';
import { assetKindForCreate } from './asset-source-kind.js';
import { readAssetActivity, type ActivityWindow } from './activity.js';
import { assetSourceReferenceKind } from '../../contracts/asset-source-kind.js';
import type { AssetKind } from '../../contracts/asset-kind.js';
import type { ContentStatus } from '../../contracts/content-status.js';
import { idempotent } from '../../lib/idempotency.js';
import {resolveTraceId} from '../../lib/trace.js';
import {tagGraph,type GraphQuery} from './tag-graph.js';
import { readAssetGraph, type GraphQuery as AssetGraphQuery } from '../asset-graph/query.js';
import { readGraphTopology, readGraphAssets } from '../asset-graph/topology.js';
import type pg from 'pg';
import { createHash, randomUUID } from 'node:crypto';
import { DomainError, activeSessionSql, assertScope, lock, transaction, type TaskScope, type Scope } from '../identity/store.js';
import { enqueueIntent, event, newTaskMaxAttempts } from '../tasks/model.js';
import type { AppConfig } from '../../config/config.js';
import { RagQueryService } from '../rag/query-service.js';
import { SearchQueryTiming } from '../rag/query-timing.js';
import { ContentAssetIndexService } from '../ingestion/service.js';
import { normalizeOwnedImageParts, restoreOwnedImageParts } from '../storage/image-content.js';
import { assertNoAddedImages, syncContentAssetRefs, type ContentAssetResourceRef } from './content-asset-images.js';
import { EDITABLE_MARKDOWN_MAX_CHARS } from '../../lib/kb-image-markdown.js';
import { assetFilterConfigKeys, type HomeModules } from '../app-configs/home-modules.js';
import { readPublicConfigs } from '../app-configs/read.js';
import type { AssetReadCache, CachedAssetRead } from './asset-read-cache.js';
import type { AssetPageCache } from './home-page-cache.js';
import { assetFilterOptions, listContentAssetPage, readLiveAssetPage } from './content-asset-list.js';
import { readLinkCards } from './link-card.js';
import type { ResourceClaims } from '../storage/resource-claims.js';
import { findAudioTranscript, readAudioTranscriptDetail, type AudioTranscriptDetail, isAudioTranscriptDetail } from '../funasr/transcript-data.js';
import { readDocumentImportStatus, readGerminationStatus, readOutlineStatus } from './part-status.js';
import { filePartBody, findFileDocument, isReadyFileDocument, prepareResourceDocument,
 readyFileDocument, saveEditedFileDocument, type ReadyFileDocument } from '../file-documents/repository.js';
import { readFileIntent, type FileReadRequest } from '../file-documents/reader.js';
import { fileAssetReceiptCodec } from '../file-documents/asset-receipt.js';
export const ASSET_TAG_PAGE_SIZE = 20;
const sha=(v:string)=>createHash('sha256').update(v).digest('hex');
const normalize=(v:string)=>v.trim().normalize('NFKC').toLocaleLowerCase();
const folderEtag=(id:string,version:number)=>`"folder-${id}-${version}"`;
interface ContentAssetStateRow {
 content_asset_id: string;
 content_asset_revision: string;
 content_asset_revision_id: string;
 etag: string;
 state: 'active' | 'deleted';
}
interface OutlineSelection {
 runId: string;
 itemKey: string;
 templateVersion: number;
 sourceRevision: string;
}

interface SavedPart {
 part: string; part_revision_id: string; content_markdown: string; content_sha256: string; file_document_id: string | null;
}
function isSavedParts(value: unknown): value is SavedPart[] {
 return Array.isArray(value) && value.length<=3 && value.every(row => row && typeof row.part==='string'
  && typeof row.part_revision_id==='string' && typeof row.content_markdown==='string' && typeof row.content_sha256==='string'
  && (row.file_document_id===null || typeof row.file_document_id==='string'));
}
type TagPage = {items: Array<{tagId: string; displayName: string; normalizedName: string}>; nextCursor: string | null};
function isTagPage(value: unknown): value is TagPage {
 const page=value as TagPage | null;
 return Boolean(page && Array.isArray(page.items) && page.items.length<=ASSET_TAG_PAGE_SIZE
  && page.items.every(isTag) && (page.nextCursor===null || typeof page.nextCursor==='string'));
}
function isTag(value: unknown): value is TagPage['items'][number] {
 const tag=value as TagPage['items'][number] | null;
 return Boolean(tag && typeof tag.tagId==='string' && typeof tag.displayName==='string' && typeof tag.normalizedName==='string');
}
type AssetTag = {tagId: string; displayName: string; normalizedName: string; source: string};
function isAssetTags(value: unknown): value is AssetTag[] {
 return Array.isArray(value) && value.every(tag=>isTag(tag) && typeof (tag as AssetTag).source==='string');
}
interface ContentAssetRow extends ContentAssetStateRow {
 part_stamp?: string;
 initial_outline_pending: boolean;
 default_asset_unedited: boolean;
 selected_outline_run_id: string | null;
 folder_id: string | null;
 title: string;
 asset_kind: AssetKind;
 source_kind: string;
 source_id: string | null;
 tag_set_version: string;
 tag_manual_override: boolean;
 processing_status: ContentStatus;
 created_at: Date;
 updated_at: Date;
}
export interface AudioTranscriptionInput {
 assetId: string;
 resourceId: string;
 rawRevisionId: string;
 language?: 'auto';
}
export interface AudioTranscriptionQueue {
 enqueue(tx: pg.PoolClient, scope: TaskScope, input: AudioTranscriptionInput): Promise<void>;
}
export { originalAudioResource };
interface FolderRow {
 folder_id: string;
 user_id: string;
 parent_folder_id: string | null;
 display_name: string;
 normalized_name: string;
 state: 'active' | 'deleted';
 current_revision_id: string;
 revision: string;
}
interface FolderStateRow extends FolderRow {
 deleted_by_folder_id: string | null;
}
function toFolderDto(folder: FolderRow, contentCursor: string) {
 return {
  folderId: folder.folder_id,
  parentFolderId: folder.parent_folder_id,
  displayName: folder.display_name,
  normalizedName: folder.normalized_name,
  state: folder.state,
  currentRevisionId: folder.current_revision_id,
  etag: folderEtag(folder.folder_id, Number(folder.revision)),
  contentCursor,
 };
}
export const contentAssetPartTitles = { raw: '内容', outline: '纲要', germination: '深度洞察' } as const;
type Part = keyof typeof contentAssetPartTitles;
const parts = Object.keys(contentAssetPartTitles);
function checkPart(part:string):asserts part is Part{if(!parts.includes(part))throw new DomainError(400,'CONTENT_ASSET_PART_INVALID');}
function checkContentAssetParts(values:Record<string,string>,mode:'create'|'update'|'input'='update'):void{
 for(const [part,text] of Object.entries(values)){
  checkPart(part);const limit=mode==='input'?EDITABLE_MARKDOWN_MAX_CHARS:mode==='create'&&part!=='raw'?200000:CONTENT_ASSET_PART_MAX_CHARS;
  if(text.length<=limit)continue;
  let chars=0;
  for(let offset=0;offset<text.length;offset+=text.codePointAt(offset)!>0xffff?2:1)
   if(++chars>limit)throw new DomainError(400,'CONTENT_ASSET_CONTENT_TOO_LARGE');
 }
}
type CreateAssetInput = {title:string;folderId?:string|null;parts:Record<string,string>;resourceRefs?:ContentAssetResourceRef[];assetKind?:AssetKind;sourceKind:AssetSource;sourceId?:string;chatSource?:ChatSource;processingStatus?:'ready'};

export class ContentAssetService {
 constructor(readonly pool:pg.Pool,readonly secret:string,readonly config?:AppConfig,private readonly ragQuery?:RagQueryService,
  private readonly resourceClaims?:ResourceClaims,private readonly audioTranscription?:AudioTranscriptionQueue, private readonly listCache?: { pages: AssetPageCache; modules: HomeModules }, private readonly readCache?: AssetReadCache,
  private readonly newsFeed?: Pick<NewsFeed,'sourceForSave'>){}
 private async indexContentAsset(tx: pg.PoolClient, scope: Pick<Scope, 'userId' | 'traceId'>, contentAssetId: string) {
  if (this.config?.kb.contentAssetEnabled) {
   await new ContentAssetIndexService(this.pool, this.config).scheduleOwned(tx, scope, contentAssetId);
  }
 }
 // Serialize placements with folder tree changes. ContentAsset mutations may share the
 // fence so independent account/resource and contentAsset row locks retain their order.
 private async lockTree(tx:pg.PoolClient,userId:string,shared=false){await tx.query(`SELECT ${shared?'pg_advisory_xact_lock_shared':'pg_advisory_xact_lock'}(hashtextextended($1,0))`,[`asset-tree:${userId}`]);}
 private async findContentAsset(tx: pg.PoolClient, scope: Pick<Scope,'userId'>, contentAssetId: string,
  lock: '' | 'FOR SHARE OF asset' | 'FOR UPDATE OF asset' = '', readParts = false) {
  const { rows: [contentAsset] } = await tx.query<ContentAssetRow>(
   `SELECT asset.*${readParts ? `, (SELECT json_agg(json_build_array(p.part,p.part_revision_id,p.xmin::text) ORDER BY p.part)::text
      FROM content_asset_parts p WHERE p.content_asset_id=asset.content_asset_id) AS part_stamp` : ''} FROM content_assets asset
    WHERE asset.content_asset_id=$1 AND asset.user_id=$2 ${lock}`,
   [contentAssetId, scope.userId],
  );
  return contentAsset;
 }
 private async assertActiveFolder(tx: pg.PoolClient, userId: string, folderId: string | null) {
  if (folderId === null) return;
  const result = await tx.query(
   "SELECT 1 FROM asset_folders WHERE folder_id=$1 AND user_id=$2 AND state='active' FOR SHARE",
   [folderId, userId],
  );
  if (!result.rowCount) throw new DomainError(404, 'FOLDER_NOT_FOUND');
 }
 private async outlineSelection(tx: pg.PoolClient, userId: string, asset: ContentAssetRow) {
  if (!asset.selected_outline_run_id) return null;
  const {rows:[selection]} = await tx.query<OutlineSelection>(
   `SELECT id AS "runId",item_key AS "itemKey",template_version AS "templateVersion",source_revision AS "sourceRevision"
    FROM ai_template_runs WHERE id=$1 AND user_id=$2 AND content_asset_id=$3
    AND scene_key='content_asset_outline' AND state='succeeded'`,
   [asset.selected_outline_run_id,userId,asset.content_asset_id]);
  return selection ?? null;
 }
 private async outlineTitle(tx: pg.PoolClient, selection: OutlineSelection | null) {
  if (!selection) return;
  const {rows:[template]} = await tx.query<{title:string}>(
   'SELECT title FROM ai_outline_template_titles WHERE template_version=$1 AND item_key=$2',
   [selection.templateVersion,selection.itemKey]);
  return template?.title;
 }
 private async savedParts(tx: pg.PoolClient, userId: string, asset: ContentAssetRow, requestedParts: string[], cached?: CachedAssetRead<SavedPart[]>) {
  const load = async () => (await tx.query<SavedPart>(
   'SELECT part,part_revision_id,content_markdown,content_sha256,file_document_id FROM content_asset_read_parts WHERE content_asset_id=$1 AND part=ANY($2::text[])',
   [asset.content_asset_id,requestedParts])).rows;
  const rows = cached ? await cached(tx, JSON.stringify([asset.content_asset_revision_id,asset.part_stamp]), load) : await load();
  // File document storage has its own access and integrity checks. Cache only its saved part metadata.
  const result: SavedPart[] = [];
  for (const row of rows) result.push(row.file_document_id
   ? {...row,content_markdown:await filePartBody(tx,this.config,userId,row)} : row);
  return result;
 }
 private async contentAssetDto(tx: pg.PoolClient, scope: Scope, contentAssetId: string, lockedAsset?: ContentAssetRow, requestedParts = parts, cached?: CachedAssetRead<SavedPart[]>) {
  const contentAsset = lockedAsset ?? await this.findContentAsset(tx, scope, contentAssetId);
  if (!contentAsset) throw new DomainError(404, 'CONTENT_ASSET_NOT_FOUND');
  const folder = contentAsset.folder_id === null ? undefined : (await tx.query<{ folder_id: string }>(
   "SELECT folder_id FROM asset_folders WHERE folder_id=$1 AND user_id=$2 AND state='active'",
   [contentAsset.folder_id, scope.userId],
  )).rows[0];
  const savedParts = await this.savedParts(tx,scope.userId,contentAsset,requestedParts,cached);
  const outlineSelection = await this.outlineSelection(tx,scope.userId,contentAsset);
  const currentParts = new Map(savedParts.map(part => [part.part, part]));
  const refs = await tx.query<{resource_id:string;sha256:string|null;mime_type:string;ref_order:number;usage:string;anchor:string|null;alt:string|null}>(
   `SELECT r.resource_id,r.sha256,r.mime_type,ref.ref_order,ref.usage,ref.anchor,ref.alt
    FROM content_asset_resource_refs ref JOIN resources r ON r.resource_id=ref.resource_id AND r.user_id=$2
    WHERE ref.content_asset_id=$1 ORDER BY ref.ref_order`, [contentAssetId, scope.userId],
  );
  const { rows: [cursor] } = await tx.query<{ next_cursor: string }>(
   'SELECT next_cursor FROM account_content_state WHERE user_id=$1', [scope.userId],
  );
  const dto = {
   contentAssetId: contentAsset.content_asset_id, folderId: folder?.folder_id ?? null, title: contentAsset.title, state: contentAsset.state,
   contentAssetRevisionId: contentAsset.content_asset_revision_id,
   outlineSelection: outlineSelection ?? null,
   parts: Object.fromEntries(requestedParts.map(part => {
    const saved = currentParts.get(part);
    return [part, saved
     ? { partRevisionId: saved.part_revision_id, contentMarkdown: saved.content_markdown, contentSha256: saved.content_sha256 }
     : { partRevisionId: `absent-${contentAssetId}-${part}`, contentMarkdown: '', contentSha256: sha('') }];
   })),
   resourceRefs: refs.rows.map(ref => ({
    resourceId: ref.resource_id, order: ref.ref_order, usage: ref.usage, anchor: ref.anchor, alt: ref.alt,
    sha256: ref.sha256, mimeType: ref.mime_type,
   })),
   etag: contentAsset.etag, contentCursor: String(cursor?.next_cursor ?? 0), sourceKind: contentAsset.source_kind,
   sourceRef: contentAsset.source_id ? { kind: assetSourceReferenceKind(contentAsset.source_kind,contentAsset.asset_kind), id: contentAsset.source_id } : null,
   createdAt: contentAsset.created_at.toISOString(), updatedAt: contentAsset.updated_at.toISOString(),
  };
  if (contentAsset.asset_kind==='image' && contentAsset.state==='active'
    && dto.resourceRefs.some(r=>r.usage==='inline-image' && r.anchor==='raw')
    && !dto.resourceRefs.some(r=>r.usage==='original' && (r.anchor===null || r.anchor==='raw'))) {
   const gallery=await readPhotoGallery(tx,scope.userId,contentAssetId);
   if (gallery.legacy) {
    const inline=new Map(dto.resourceRefs.filter(r=>r.usage==='inline-image' && r.anchor==='raw').map(r=>[r.resourceId,r]));
    const originals=gallery.originals.map(({resourceId})=>({...inline.get(resourceId)!,usage:'original',anchor:null}));
    dto.resourceRefs=[...originals,...dto.resourceRefs]
     .map((ref,order)=>({...ref,order}));
   }
  }
  return dto;
 }
 private async folderDto(tx: pg.PoolClient, id: string) {
  const { rows: [folder] } = await tx.query<FolderRow>('SELECT * FROM asset_folders WHERE folder_id=$1', [id]);
  if (!folder) throw new DomainError(404, 'FOLDER_NOT_FOUND');
  const { rows: [cursor] } = await tx.query<{ next_cursor: string }>(
   'SELECT next_cursor FROM account_content_state WHERE user_id=$1', [folder.user_id],
  );
  return toFolderDto(folder, String(cursor?.next_cursor ?? 0));
 }
 async getFolder(scope:Scope,id:string){return transaction(this.pool,async tx=>{await assertScope(tx,scope);const f=await tx.query('SELECT 1 FROM asset_folders WHERE folder_id=$1 AND user_id=$2',[id,scope.userId]);if(!f.rowCount)throw new DomainError(404,'FOLDER_NOT_FOUND');return this.folderDto(tx,id);});}
 assetActivity(scope: Scope, input: ActivityWindow, signal: AbortSignal) {
  return readAssetActivity(this.pool, scope, input, signal);
 }

 async recordingStatusForChat(scope: Scope, id: string) {
  return transaction(this.pool, async tx => {
   await assertScope(tx, scope);
   const processing = await readRecordingProcessing(tx, scope.userId, id);
   if (!processing) throw new DomainError(404, 'CONTENT_ASSET_NOT_FOUND');
   const { stage, failedStage, allowedActions } = processing;
   return { stage, failedStage, retryable: allowedActions.includes('retry') };
  });
 }

 async listFolders(scope: Scope) {
  return transaction(this.pool, async tx => {
   await assertScope(tx, scope);
   const { rows } = await tx.query<FolderRow & { content_cursor: string }>(
    `SELECT folder.*, coalesce(account.next_cursor, 0)::text AS content_cursor
     FROM asset_folders folder
     LEFT JOIN account_content_state account ON account.user_id=folder.user_id
     WHERE folder.user_id=$1
     ORDER BY folder.parent_folder_id NULLS FIRST, folder.normalized_name, folder.folder_id`,
    [scope.userId],
   );
   return { folders: rows.map(folder => toFolderDto(folder, folder.content_cursor)) };
  });
 }
 async createFolder(scope:Scope,input:{displayName:string;parentFolderId?:string|null},key:string){if(!input.displayName.trim())throw new DomainError(400,'FOLDER_NAME_INVALID');return transaction(this.pool,async tx=>{await assertScope(tx,scope);await this.lockTree(tx,scope.userId);return idempotent(tx,this.secret,scope.userId,'folder.create',key,input,async()=>{if(input.parentFolderId){const p=await tx.query("SELECT 1 FROM asset_folders WHERE folder_id=$1 AND user_id=$2 AND state='active'",[input.parentFolderId,scope.userId]);if(!p.rowCount)throw new DomainError(404,'PARENT_FOLDER_NOT_FOUND');}const id=randomUUID(),rev=randomUUID();try{await tx.query('INSERT INTO asset_folders(folder_id,user_id,parent_folder_id,display_name,normalized_name,current_revision_id) VALUES($1,$2,$3,$4,$5,$6)',[id,scope.userId,input.parentFolderId??null,input.displayName.trim(),normalize(input.displayName),rev]);}catch(e){if((e as {code?:string}).code==='23505')throw new DomainError(409,'FOLDER_NAME_CONFLICT');throw e;}await advanceContentCursor(tx,scope.userId,'folder',id,'created',false,rev,1,null,null);return this.folderDto(tx,id);});});}
 async updateFolder(scope:Scope,id:string,displayName:string,ifMatch:string,key:string){return transaction(this.pool,async tx=>{await assertScope(tx,scope);await this.lockTree(tx,scope.userId);return idempotent(tx,this.secret,scope.userId,'folder.update',key,{id,displayName,ifMatch},async()=>{const f=(await tx.query('SELECT * FROM asset_folders WHERE folder_id=$1 AND user_id=$2 AND state=\'active\' FOR UPDATE',[id,scope.userId])).rows[0];if(!f)throw new DomainError(404,'FOLDER_NOT_FOUND');if(folderEtag(id,Number(f.revision))!==ifMatch)throw new DomainError(412,'FOLDER_REVISION_MISMATCH');const rev=randomUUID(),v=Number(f.revision)+1;await tx.query('UPDATE asset_folders SET display_name=$2,normalized_name=$3,current_revision_id=$4,revision=$5,updated_at=now() WHERE folder_id=$1',[id,displayName.trim(),normalize(displayName),rev,v]);await advanceContentCursor(tx,scope.userId,'folder',id,'updated',false,rev,v,f.current_revision_id,Number(f.revision));return this.folderDto(tx,id);});});}
 private async assertNoCycle(tx:pg.PoolClient,userId:string,id:string,parent:string|null){if(!parent)return;const r=await tx.query(`WITH RECURSIVE chain(id) AS (SELECT $1::uuid UNION ALL SELECT parent_folder_id FROM asset_folders f JOIN chain c ON f.folder_id=c.id WHERE f.parent_folder_id IS NOT NULL) SELECT 1 FROM chain WHERE id=$2 LIMIT 1`,[parent,id]);if(r.rowCount)throw new DomainError(409,'FOLDER_CYCLE');const p=await tx.query("SELECT 1 FROM asset_folders WHERE folder_id=$1 AND user_id=$2 AND state='active'",[parent,userId]);if(!p.rowCount)throw new DomainError(404,'PARENT_FOLDER_NOT_FOUND');}
 async moveFolder(scope:Scope,id:string,parent:string|null,ifMatch:string,key:string){return transaction(this.pool,async tx=>{await assertScope(tx,scope);await this.lockTree(tx,scope.userId);return idempotent(tx,this.secret,scope.userId,'folder.move',key,{id,parent,ifMatch},async()=>{const f=(await tx.query('SELECT * FROM asset_folders WHERE folder_id=$1 AND user_id=$2 AND state=\'active\' FOR UPDATE',[id,scope.userId])).rows[0];if(!f)throw new DomainError(404,'FOLDER_NOT_FOUND');if(folderEtag(id,Number(f.revision))!==ifMatch)throw new DomainError(412,'FOLDER_REVISION_MISMATCH');await this.assertNoCycle(tx,scope.userId,id,parent);const rev=randomUUID(),v=Number(f.revision)+1;await tx.query('UPDATE asset_folders SET parent_folder_id=$2,current_revision_id=$3,revision=$4,updated_at=now() WHERE folder_id=$1',[id,parent,rev,v]);return advanceContentCursor(tx,scope.userId,'folder',id,'moved',false,rev,v,f.current_revision_id,Number(f.revision));});});}
 async deleteFolder(scope:Scope,id:string,ifMatch:string,key:string,restore=false){
  return transaction(this.pool,async tx=>{
   await assertScope(tx,scope);await this.lockTree(tx,scope.userId);
   return idempotent(tx,this.secret,scope.userId,restore?'folder.restore':'folder.delete',key,{id,ifMatch},async()=>{
    const root=(await tx.query<FolderStateRow>('SELECT * FROM asset_folders WHERE folder_id=$1 AND user_id=$2 FOR UPDATE',[id,scope.userId])).rows[0];
    if(!root)throw new DomainError(404,'FOLDER_NOT_FOUND');
    if(folderEtag(id,Number(root.revision))!==ifMatch)throw new DomainError(412,'FOLDER_REVISION_MISMATCH');
    if(root.state!==(restore?'deleted':'active'))throw new DomainError(409,'FOLDER_STATE_CONFLICT');
    if(restore&&root.parent_folder_id&&!(await tx.query("SELECT 1 FROM asset_folders WHERE folder_id=$1 AND user_id=$2 AND state='active' FOR SHARE",[root.parent_folder_id,scope.userId])).rowCount)throw new DomainError(409,'PARENT_FOLDER_DELETED');
    const folders=(await tx.query<FolderStateRow>(restore?
     `SELECT * FROM asset_folders WHERE user_id=$2 AND state='deleted' AND (folder_id=$1 OR deleted_by_folder_id=$1) ORDER BY folder_id FOR UPDATE`:
     `WITH RECURSIVE tree(id) AS (SELECT $1::uuid UNION SELECT f.folder_id FROM asset_folders f JOIN tree t ON f.parent_folder_id=t.id WHERE f.user_id=$2)
      SELECT f.* FROM asset_folders f JOIN tree t ON t.id=f.folder_id WHERE f.user_id=$2 AND f.state='active' ORDER BY f.folder_id FOR UPDATE OF f`,[id,scope.userId])).rows;
    const state=restore?'active':'deleted';
    const receipts=[];
    for(const folder of folders){
     const revision=Number(folder.revision)+1,revisionId=randomUUID();
     await tx.query('UPDATE asset_folders SET state=$2,deleted_by_folder_id=$3,revision=$4,current_revision_id=$5,updated_at=now() WHERE folder_id=$1',[folder.folder_id,state,restore?null:id,revision,revisionId]);
     receipts.push(await advanceContentCursor(tx,scope.userId,'folder',folder.folder_id,restore?'restored':'deleted',!restore,revisionId,revision,folder.current_revision_id,Number(folder.revision)));
    }
    return {affectedObjectCount:receipts.length,firstContentCursor:receipts[0]!.cursor,contentCursor:receipts.at(-1)!.cursor};
   });
  });
 }

 async listAssetTags(scope: Scope, cursor?: string) {
  const cached = await this.readCache?.prepare(scope,'tag-page',cursor ?? '',isTagPage);
  return transaction(this.pool, async tx => {
   let stamp: string | undefined;
   if (cached && !scope.chatExecution) {
    const {rows:[row]} = await tx.query<{stamp:string|null}>(`SELECT (SELECT next_cursor::text FROM account_content_state WHERE user_id=$2) AS stamp
     FROM (${activeSessionSql}) session`, [scope.sessionId,scope.userId]);
    if (!row) throw new DomainError(401,'AUTH_SESSION_EXPIRED');
    stamp=row.stamp ?? undefined;
   } else await assertScope(tx,scope);
   const load = async () => {
    const { rows } = await tx.query<TagPage['items'][number]>(
     `SELECT tag_id AS "tagId", display_name AS "displayName", normalized_name AS "normalizedName"
      FROM asset_tags WHERE user_id = $1 AND normalized_name > $2
      ORDER BY normalized_name LIMIT $3`, [scope.userId, cursor ?? '', ASSET_TAG_PAGE_SIZE + 1]);
    const items = rows.slice(0, ASSET_TAG_PAGE_SIZE);
    return { items, nextCursor: rows.length > ASSET_TAG_PAGE_SIZE ? items[ASSET_TAG_PAGE_SIZE - 1]!.normalizedName : null };
   };
   return cached ? cached(tx,stamp,load) : load();
  });
 }
 async listContentAssets(scope:Scope,cursor?:string,selectedKinds?:AssetKind[],bindingId?:string,name?:string,keyword?:string,selectedIds?:string[],selectedSources?:string[]){
  const load = async (tx: pg.PoolClient) => {
   await assertScope(tx,scope);
   const binding=bindingId ? await requireActiveRecorderBinding(tx,scope.userId,bindingId) : undefined;
   return listContentAssetPage(tx,scope.userId,cursor,selectedKinds,binding,name,keyword,this.config,selectedIds,selectedSources);
  };
  const read = async (tx: pg.PoolClient) => readLiveAssetPage(tx, scope.userId, await load(tx));
  const cache = this.listCache;
  if (!cache) return transaction(this.pool, async tx => ({
   ...await read(tx), ...assetFilterOptions(await readPublicConfigs(tx, assetFilterConfigKeys)),
  }));
  // Exact-card refreshes and text searches can depend on independently updated indices and filenames.
  const usePageCache = !scope.chatExecution && !selectedIds && name === undefined && keyword === undefined;
  const page = usePageCache ? await cache.pages.read(this.pool, scope,
   cache.pages.address(scope.userId, cursor, selectedKinds, bindingId, selectedSources), bindingId, load)
   : await transaction(this.pool, read);
  return {...page, ...assetFilterOptions(await cache.modules.publicValues(assetFilterConfigKeys))};
 }

 async listRecordings(scope: Scope, deviceId: string) {
  return transaction(this.pool,async tx=>{
   await assertScope(tx,scope);
   const binding=await requireActiveRecorderByDevice(tx, scope.userId, deviceId);
   return {items: await listArchivedRecordings(tx, scope.userId, binding.deviceId)};
  });
 }
 async archiveRecording(scope:Scope,deviceId:string,input:{sourceKind:typeof RECORDER_SOURCE_KIND;uploadId:string;recordingKey:string;title?:string;durationMs?:number},key:string){
  assertRecordingDuration(input.durationMs);
  return transaction(this.pool,async tx=>{
   await assertScope(tx,scope);
   const binding=await requireActiveRecorderByDevice(tx, scope.userId, deviceId);
   const sourceId=recordingSourceId(binding.deviceId,input.recordingKey);
   await this.lockTree(tx,scope.userId,true);
   await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))',[JSON.stringify(['recorder-source',scope.userId,sourceId])]);
   const lookup = () => recordingArchiveStatus(tx, scope.userId, sourceId, input.recordingKey);
   const uploadId = input.uploadId.toLowerCase();
   const receiptScope = {bindingId: binding.bindingId, recordingKey: input.recordingKey};
   const confirmUpload = async () => {
    if (!this.resourceClaims) throw new DomainError(503, 'RECORDING_UPLOAD_UNAVAILABLE');
    const saved = await lookup();
    if (saved.contentAssetId) {
     // Another upload already created this asset. A new receipt still has to belong to this binding.
     await this.resourceClaims.requireCompletedUpload(scope, uploadId, receiptScope);
     return saved.contentAssetId;
    }
    if (binding.generationMode === 'auto' && binding.transcriptionLanguage !== 'auto') {
     throw new DomainError(409, 'RECORDING_LANGUAGE_UNSUPPORTED');
    }
    await this.resourceClaims.ensure(tx, scope, undefined, [uploadId], {...receiptScope, durationMs: input.durationMs});
    const original=await tx.query<{file_name:string}>('SELECT file_name FROM resources WHERE resource_id=$1 AND user_id=$2',[uploadId,scope.userId]);
    const asset=await this.createAssetInTransaction(tx,scope,{
     title:input.title??original.rows[0]!.file_name,assetKind:'audio',sourceKind:input.sourceKind,sourceId,
     resourceRefs:[{resourceId:uploadId,usage:'original'}],parts:{raw:''},
    },undefined,binding.generationMode);
    return asset.contentAssetId;
   };
   // A claimed Redis receipt is removed. Remember which binding confirmed the upload for the retry window,
   // including retries with a fresh request key. Rebinding changes both idempotency fingerprints.
   await idempotent(tx, this.secret, scope.userId, 'recorder.archive', key, {bindingId: binding.bindingId, ...input}, () =>
    idempotent(tx, this.secret, scope.userId, 'recorder.confirm-upload', uploadId, receiptScope, confirmUpload));
   const current=await lookup();
   const processing=current.status==='synced' && current.contentAssetId ? await readRecordingProcessing(tx,scope.userId,current.contentAssetId) : undefined;
   return {...current,processing};
  });
 }
 async getContentAsset(scope: Scope, id: string, revisionId?: string, projection: 'all' | 'raw' = 'all') {
  const [saved, transcript] = await Promise.all([
   this.readCache?.prepare(scope,`parts:${projection}`,id,isSavedParts),
   this.readCache?.prepare<AudioTranscriptDetail>(scope,'transcript-detail',id,isAudioTranscriptDetail),
  ]);
  return transaction(this.pool, async tx => {
   await assertScope(tx, scope);

   const contentAsset = await this.findContentAsset(tx, scope, id, 'FOR SHARE OF asset', Boolean(saved));
   if (!contentAsset) throw new DomainError(404, 'CONTENT_ASSET_NOT_FOUND');
   if (revisionId && (contentAsset.content_asset_revision_id !== revisionId || contentAsset.state !== 'active')) {
    throw new DomainError(409, 'CONTENT_ASSET_REVISION_MISMATCH');
   }
   const resourceId = contentAsset.state === 'active' && contentAsset.asset_kind === 'audio' && contentAsset.processing_status === 'ready'
    ? await originalAudioResource(tx, scope.userId, id) : undefined;
   const ref = resourceId ? await findAudioTranscript(tx, id, scope.userId, resourceId, false) : undefined;
   const audioTranscript = ref ? transcript
    ? await transcript(tx,ref.cacheStamp,()=>readAudioTranscriptDetail(tx,ref))
    : await readAudioTranscriptDetail(tx,ref) : undefined;
   const dto = await this.contentAssetDto(tx, scope, id, contentAsset, projection === 'raw' ? ['raw'] : parts,saved);
   const outlineTemplateTitle = await this.outlineTitle(tx,dto.outlineSelection);
   const linkCard = contentAsset.state === 'active' && contentAsset.asset_kind === 'link'
    ? (await readLinkCards(tx, scope.userId, [contentAsset.content_asset_id])).get(contentAsset.content_asset_id) : undefined;
   const ocrStatus = contentAsset.asset_kind==='image' && contentAsset.state==='active'
    ? await readImageOcrStatus(tx,scope.userId,id) : undefined;
   return {
    ...dto,
    ...(ocrStatus && {ocrStatus}),
    outlineTemplateTitle,
    ...linkCard,
    assetKind: contentAsset.asset_kind,
    ...(contentAsset.asset_kind === 'audio' ? { durationMs: await readAudioDuration(tx, scope.userId, id) } : {}),
    contentStatus: await readDocumentImportStatus(tx, scope.userId, contentAsset, dto.parts.raw?.partRevisionId),
    ...(contentAsset.asset_kind==='audio' && contentAsset.state==='active' ? {processing:await readRecordingProcessing(tx,scope.userId,id)} : {}),
    audioTranscript,
   };
  });
 }
 private normalizeTagNames(names:string[]){
  const result:string[]=[];const seen=new Set<string>();
  for(const raw of names){
   if(typeof raw!=='string')throw new DomainError(400,'TAG_INVALID');
   const displayName=raw.normalize('NFKC').trim(),normalized=displayName.toLowerCase();
   if(!displayName||[...displayName].length>24||[...normalized].length>24||[...displayName].some(ch=>(ch.codePointAt(0)??0)<32||(ch.codePointAt(0)??0)===127))throw new DomainError(400,'TAG_INVALID');
   if(!seen.has(normalized)){seen.add(normalized);result.push(displayName);}
  }
  if(result.length>20)throw new DomainError(400,'TAG_LIMIT_EXCEEDED');
  return result;
 }
 private async tagDto(tx:pg.PoolClient,scope:Scope,contentAssetId:string,cached?:CachedAssetRead<AssetTag[]>){
  const asset=await this.findContentAsset(tx,scope,contentAssetId);
  if(!asset)throw new DomainError(404,'CONTENT_ASSET_NOT_FOUND');
  const load = async () => (await tx.query<{tag_id:string;display_name:string;normalized_name:string;source:string}>(
   `SELECT t.tag_id,t.display_name,t.normalized_name,membership.source FROM content_asset_tags membership JOIN asset_tags t ON t.tag_id=membership.tag_id AND t.user_id=$2 WHERE membership.content_asset_id=$1 ORDER BY t.normalized_name,t.tag_id`,
   [contentAssetId,scope.userId])).rows.map(x=>({tagId:x.tag_id,displayName:x.display_name,normalizedName:x.normalized_name,source:x.source}));
  const tags = cached ? await cached(tx,String(asset.tag_set_version),load) : await load();
  const processingStatus=asset.processing_status==='ready'?'ready':'needs-processing';
  return {contentAssetId,tags,tagSetVersion:Number(asset.tag_set_version),tagEtag:`"tags-${contentAssetId}-${asset.tag_set_version}"`,manualOverride:asset.tag_manual_override,contentAssetEtag:asset.etag,processingStatus,suggestions:[],extraction:null};
 }
 private async applyTagSetTx(tx:pg.PoolClient,userId:string,contentAssetId:string,names:string[]){
  const normalized=this.normalizeTagNames(names);
  const ids:string[]=[];
  // Stable lock ordering for shared account labels.
  for(const displayName of normalized.sort((a,b)=>a.toLowerCase().localeCompare(b.toLowerCase()))){
   const row=(await tx.query(`INSERT INTO asset_tags(tag_id,user_id,normalized_name,display_name,source) VALUES($1,$2,$3,$4,'manual') ON CONFLICT(user_id,normalized_name) DO UPDATE SET display_name=asset_tags.display_name RETURNING tag_id`,[randomUUID(),userId,displayName.toLowerCase(),displayName])).rows[0];ids.push(row.tag_id);
  }
  await tx.query(`DELETE FROM content_asset_tags membership USING asset_tags t
   WHERE membership.content_asset_id=$1 AND membership.tag_id=t.tag_id AND t.user_id=$2`,[contentAssetId,userId]);
  for(const tagId of ids)await tx.query("INSERT INTO content_asset_tags(content_asset_id,tag_id,source) VALUES($1,$2,'manual')",[contentAssetId,tagId]);
  const updated=(await tx.query('UPDATE content_assets SET tag_set_version=tag_set_version+1,tag_manual_override=true WHERE content_asset_id=$1 RETURNING tag_set_version',[contentAssetId])).rows[0];
  await advanceContentCursor(tx,userId,'content_asset',contentAssetId,'updated',false,null,Number(updated.tag_set_version),null,null);
 }
 async contentAssetTags(scope:Scope,contentAssetId:string){
  const cached = await this.readCache?.prepare(scope,'asset-tags',contentAssetId,isAssetTags);
  return transaction(this.pool,async tx=>{
   await assertScope(tx,scope);return this.tagDto(tx,scope,contentAssetId,cached);
  },undefined,{isolation:'repeatable read'});
 }
 private async mutateTags(scope:Scope,contentAssetId:string,change:{replace?:string[];add?:string;remove?:string;rename?:{tagId:string;name:string}},ifMatch:string,key:string){
  return transaction(this.pool,async tx=>{
   await assertScope(tx,scope);
   const result=await idempotent(tx,this.secret,scope.userId,'content-asset.tags.mutate',key,{contentAssetId,change,ifMatch},async()=>{
    const asset=await this.findContentAsset(tx,scope,contentAssetId,'FOR UPDATE OF asset');
    if(!asset||asset.state!=='active')throw new DomainError(404,'CONTENT_ASSET_NOT_FOUND');
    if(ifMatch!==`"tags-${contentAssetId}-${asset.tag_set_version}"`)throw new DomainError(412,'TAG_REVISION_MISMATCH');
    const view=await this.tagDto(tx,scope,contentAssetId);let names=view.tags.map(t=>t.displayName as string);
    if(change.replace)names=change.replace;
    if(change.add!==undefined)names.push(change.add);
    if(change.remove||change.rename){
     const id=change.remove??change.rename!.tagId;
     if(!view.tags.some(t=>t.tagId===id))throw new DomainError(404,'TAG_NOT_FOUND');
     names=view.tags.flatMap(t=>t.tagId!==id?[t.displayName as string]:change.rename?[change.rename.name]:[]);
    }
    await this.applyTagSetTx(tx,scope.userId,contentAssetId,names);
    return this.tagDto(tx,scope,contentAssetId);
   });
   // A receipt from before the retirement may still contain old suggestions.
   return {...result,suggestions:[],extraction:null};
  });
 }
 async replaceContentAssetTags(scope:Scope,contentAssetId:string,names:string[],ifMatch:string,key:string){return this.mutateTags(scope,contentAssetId,{replace:names},ifMatch,key);}
 async addContentAssetTag(scope:Scope,contentAssetId:string,name:string,ifMatch:string,key:string){return this.mutateTags(scope,contentAssetId,{add:name},ifMatch,key);}
 async removeContentAssetTag(scope:Scope,contentAssetId:string,tagId:string,ifMatch:string,key:string){return this.mutateTags(scope,contentAssetId,{remove:tagId},ifMatch,key);}
 async renameContentAssetTag(scope:Scope,contentAssetId:string,tagId:string,name:string,ifMatch:string,key:string){return this.mutateTags(scope,contentAssetId,{rename:{tagId,name}},ifMatch,key);}
 async importContentAsset(scope:Scope,input:{sourceKind:SourceFor<'file'>;title:string;mimeType:string;content:string;folderId?:string|null;sourceUrl?:string;resourceRefs?:Array<{resourceId:string;usage:string}>},key:string){
  if(!['text/plain','text/markdown'].includes(input.mimeType))throw new DomainError(400,'IMPORT_CONTENT_TYPE_UNSUPPORTED');
  if(typeof input.content!=='string'||!input.content.trim())throw new DomainError(400,'IMPORT_CONTENT_INVALID');
  checkContentAssetParts({raw:input.content},'input');
  // Retain the original processingStatus input in existing import idempotency digests.
  const contentAsset=await this.createContentAsset(scope,{title:input.title,folderId:input.folderId,assetKind:'file',sourceKind:input.sourceKind,sourceId:input.sourceUrl,resourceRefs:input.resourceRefs,processingStatus:'ready',parts:{raw:input.content,outline:'',germination:''}},key);
  return {status:'ready' as const,contentAsset};
 }
 private async pendingAudioAsset(tx:pg.PoolClient,userId:string,input:AudioTranscriptionInput,lock=false){
  const {rows:[asset]}=await tx.query<ContentAssetRow>(`SELECT asset.* FROM content_assets asset
   JOIN users u ON u.id=asset.user_id AND u.status='active' AND u.deleted_at IS NULL
   JOIN content_asset_parts p ON p.content_asset_id=asset.content_asset_id AND p.part='raw'
   WHERE asset.content_asset_id=$1 AND asset.user_id=$2 AND p.part_revision_id=$3
    AND asset.asset_kind='audio' AND asset.state='active' AND asset.processing_status='processing'
    AND NOT EXISTS (SELECT 1 FROM video_transcription_jobs j
      WHERE j.asset_id=asset.content_asset_id AND j.audio_resource_id=$4 AND NOT EXISTS (
        SELECT 1 FROM content_asset_resource_refs ref JOIN resources r ON r.resource_id=ref.resource_id
        WHERE ref.content_asset_id=j.asset_id AND ref.usage='source-video' AND r.resource_id=j.source_resource_id
          AND asset.source_id=j.source_resource_id::text
          AND r.user_id=asset.user_id AND r.status='ready' AND r.object_version=j.source_version))
   ${lock?'FOR UPDATE OF asset':''}`,[input.assetId,userId,input.rawRevisionId,input.resourceId]);
  if(asset && await originalAudioResource(tx,userId,input.assetId)===input.resourceId)return asset;
 }
 async isAudioTranscriptionCurrent(tx:pg.PoolClient,userId:string,input:AudioTranscriptionInput){
  return Boolean(await this.pendingAudioAsset(tx,userId,input));
 }
 async finishAudioTranscription(tx:pg.PoolClient,scope:TaskScope,input:AudioTranscriptionInput & {text:string|null}){
  const asset=await this.pendingAudioAsset(tx,scope.userId,input,true);
  if(!asset)return false;
  const id=asset.content_asset_id,version=Number(asset.content_asset_revision)+1,revisionId=randomUUID();
  const text=input.text;
  const contentStatus:ContentStatus=text?.trim()?'ready':'failed';
  await tx.query(`UPDATE content_assets SET processing_status=$2,content_asset_revision=$3,content_asset_revision_id=$4,
    etag=$5,updated_at=now() WHERE content_asset_id=$1`,[id,contentStatus,version,revisionId,etag(id,version)]);
  if(text && contentStatus==='ready'){
   const rawRevision = randomUUID();
   await tx.query(`UPDATE content_asset_parts SET part_revision_id=$2,revision=revision+1,content_markdown=$3,
    content_sha256=$4,updated_at=now() WHERE content_asset_id=$1 AND part='raw'`,[id,rawRevision,text,sha(text)]);
   await this.indexContentAsset(tx, scope, id);
   if (asset.source_kind==='recorder_card' || asset.source_kind==='home_upload') await enqueueAssetTitle(tx,scope,id,input.resourceId);
   if (asset.initial_outline_pending) await enqueueInitialOutline(tx,scope,id,rawRevision,text);
  }
  await advanceContentCursor(tx,scope.userId,'content_asset',id,'updated',false,revisionId,version,asset.content_asset_revision_id,Number(asset.content_asset_revision));
  return true;
 }
 // The segment editor holds the asset row lock. Keep the plain transcript and the
 // revision consumed by outline generation in one transaction, without scheduling a new outline.
 async saveCorrectedTranscript(tx: pg.PoolClient, scope: Scope, id: string,
  asset: Pick<ContentAssetRow,'content_asset_revision'|'content_asset_revision_id'>, text: string) {
  // A correction is plain text. It must never create an unvalidated Resource link.
  if (/<kbimage\b/iu.test(text)) {
   let hasImages=true;
   try { hasImages=kbImages(text).length>0; } catch { /* invalid canonical markup */ }
   if (hasImages) throw new DomainError(400,'TRANSCRIPT_SEGMENT_TEXT_INVALID');
  }
  const rawPartRevisionId=randomUUID();
  await tx.query(`INSERT INTO content_asset_parts(content_asset_id,part,part_revision_id,revision,content_markdown,content_sha256)
    VALUES($1,'raw',$2,1,$3,$4) ON CONFLICT(content_asset_id,part) DO UPDATE SET
    part_revision_id=excluded.part_revision_id,revision=content_asset_parts.revision+1,
    content_markdown=excluded.content_markdown,content_sha256=excluded.content_sha256,updated_at=now()`,
   [id,rawPartRevisionId,text,sha(text)]);
  const etag=await advanceContentAssetMetadataRevision(tx,scope.userId,id,asset);
  await this.indexContentAsset(tx,scope,id);
  return {etag,rawPartRevisionId};
 }
 async saveExtractedLink(tx: pg.PoolClient, scope: Scope, sourceKind: SourceFor<'link'>, url: string, body: Awaited<ReturnType<LinkExtractor['extract']>>) {
  const owner = await tx.query("SELECT id FROM users WHERE id=$1 AND status='active' AND deleted_at IS NULL FOR SHARE", [scope.userId]);
  if (!owner.rowCount) throw new DomainError(404, 'LINK_OWNER_UNAVAILABLE');
  return this.createAssetInTransaction(tx,scope,{
   title:body.title, sourceKind, assetKind:'link', sourceId:url, parts:{raw:body.markdown}
  });
 }
 async submitVideoTranscription(scope: Scope, input: VideoTranscriptionInput, key: string) {
  const sourceId = input.videoResourceId.toLowerCase();
  const folderId = input.folderId?.toLowerCase() ?? null;
  return transaction(this.pool, async tx => {
   await assertScope(tx,scope);
   await this.lockTree(tx,scope.userId,true);
   return idempotent(tx,this.secret,scope.userId,'video-transcription.create',key,{sourceId,folderId,title:input.title},async () => {
    const {bucket,credits} = videoAdmission(this.config);
    await this.resourceClaims?.ensure(tx,scope,undefined,[sourceId],undefined,undefined,input.sourceKind);
    const source = await requireVideoResource(tx,scope.userId,sourceId,bucket);
    const title = videoAssetTitle(input.title,source.file_name);
    const asset = await this.createAssetInTransaction(tx,scope,{
     title, folderId, assetKind:'audio', sourceKind:input.sourceKind, sourceId,
     resourceRefs:[{resourceId:sourceId,usage:'source-video'}], parts:{raw:''},
    },undefined,'video');
    const taskId = await enqueueVideoPreparation(tx,scope,asset.contentAssetId,asset.parts.raw!.partRevisionId,
      sourceId,source.object_version,credits,input.title === undefined ? title : undefined);
    return {contentAssetId:asset.contentAssetId,taskId};
   });
  });
 }
 private receiptCodec(tx:pg.PoolClient,userId:string) {
  return this.config?.manticore ? fileAssetReceiptCodec<Awaited<ReturnType<ContentAssetService['contentAssetDto']>>>(tx,this.config,userId) : undefined;
 }

 private async attachFileDocument(tx:pg.PoolClient,scope:Scope,id:string,document:ReadyFileDocument,pendingOnly=false) {
  const changed=await tx.query(`UPDATE content_asset_parts SET file_document_id=$2,pending_file_document_id=NULL,content_markdown='',
    content_sha256=$3,part_revision_id=$4,revision=revision+1,updated_at=now()
    WHERE content_asset_id=$1 AND part='raw' AND (NOT $5::boolean OR pending_file_document_id=$2)`,
    [id,document.id,document.content_sha256,randomUUID(),pendingOnly]);
  if(!changed.rowCount)return false;
  await tx.query(`UPDATE content_assets SET initial_outline_pending=false,processing_status='ready'
    WHERE content_asset_id=$1 AND user_id=$2`,[id,scope.userId]);
  return true;
 }

 private async bindSharedOriginal(tx:pg.PoolClient,scope:Scope,id:string,original:Awaited<ReturnType<typeof fileOriginal>>) {
  if (!original || !isDocumentImport(original.fileName) || /^(?:image|audio|video)\//iu.test(original.mimeType))
   return undefined;
  if (!this.config?.manticore) throw new DomainError(503,'FILE_DOCUMENT_STORE_UNAVAILABLE');
  const document=await prepareResourceDocument(tx,scope,{...original,sizeBytes:Number(original.storedSize)},this.config,true);
  if (isReadyFileDocument(document)) {
   await this.attachFileDocument(tx,scope,id,document);
   return { pending:false };
  }
  await tx.query("UPDATE content_asset_parts SET pending_file_document_id=$2 WHERE content_asset_id=$1 AND part='raw'",[id,document.id]);
  await tx.query(`UPDATE content_assets SET initial_outline_pending=true,processing_status='processing'
    WHERE content_asset_id=$1 AND user_id=$2`,[id,scope.userId]);
  return { pending:true };
 }

 /** Called by the shared parse task after its document and parser receipt commit.
  * Asset binding acquires the document row before commit, so an earlier pending
  * binding is visible here; a later binding can attach the already ready row. */
 async publishFileDocumentForAssets(tx:pg.PoolClient,scope:Scope,documentId:string) {
  const document=await findFileDocument(tx,scope.userId,documentId);
  if (!isReadyFileDocument(document)) return;
  await this.lockTree(tx,scope.userId,true);
  const {rows}=await tx.query<ContentAssetRow>(`SELECT a.* FROM content_assets a
    JOIN content_asset_parts p ON p.content_asset_id=a.content_asset_id AND p.part='raw'
    WHERE a.user_id=$1 AND a.state='active' AND a.asset_kind='file' AND p.pending_file_document_id=$2
    AND EXISTS(SELECT 1 FROM content_asset_resource_refs ref WHERE ref.content_asset_id=a.content_asset_id
      AND ref.usage='original' AND ref.resource_id=$3)
    ORDER BY a.content_asset_id FOR UPDATE OF a`,[scope.userId,documentId,document.resource_id]);
  for (const asset of rows) {
   if(!await this.attachFileDocument(tx,scope,asset.content_asset_id,document,true))continue;
   await advanceContentAssetMetadataRevision(tx,scope.userId,asset.content_asset_id,asset);
   await this.indexContentAsset(tx,scope,asset.content_asset_id);
  }
 }

 private async saveArticle(scope:Scope,input:CreateAssetInput,key:string,articleId:string){
  if(!/^[1-9][0-9]{0,15}$/.test(articleId)||Number(articleId)>maxArticleId)
   throw new DomainError(400,'NEWS_ARTICLE_INVALID');
  assetKindForCreate(input.sourceKind,input.assetKind);
  await assertScope(this.pool,scope);
  const lookup='SELECT * FROM content_assets WHERE user_id=$1 AND news_article_id=$2';
  const params=[scope.userId,articleId];
  // Replays (including deleted assets) must work even after the article ages out.
  const existing=await this.pool.query('SELECT 1 FROM content_assets WHERE user_id=$1 AND news_article_id=$2',params);
  const source=existing.rowCount ? undefined : await this.newsFeed?.sourceForSave(articleId);
  return transaction(this.pool,async tx=>{
   await assertScope(tx,scope);
   await lock(tx,`news-asset:${scope.userId}:${articleId}`);
   const {rows:[saved]}=await tx.query<ContentAssetRow>(lookup+' FOR SHARE',params);
   if(saved?.state==='deleted')throw new DomainError(409,'NEWS_ASSET_DELETED');
   return idempotent(tx,this.secret,scope.userId,'content-asset.create',key,input,async()=>{
    if(saved)return this.contentAssetDto(tx,scope,saved.content_asset_id,saved);
    if(!source)throw new DomainError(503,'NEWS_FEED_UNAVAILABLE');
    const visible=await tx.query('SELECT 1 FROM news_feed_candidates WHERE article_id=$1 AND input_hash=$2 LIMIT 1',
     [articleId,source.hash]);
    if(!visible.rowCount)throw new DomainError(404,'NEWS_ARTICLE_NOT_FOUND');
    const asset=await this.createAssetInTransaction(tx,scope,{...input,sourceId:source.url});
    await tx.query('UPDATE content_assets SET news_article_id=$1 WHERE user_id=$2 AND content_asset_id=$3',
     [articleId,scope.userId,asset.contentAssetId]);
    return asset;
   },86400,this.receiptCodec(tx,scope.userId));
  });
 }

 async createContentAsset(scope:Scope,input:CreateAssetInput,key:string){
  if(input.sourceKind===RECORDER_SOURCE_KIND)throw new DomainError(400,'CONTENT_ASSET_SOURCE_RESERVED');
  if(input.sourceKind===assetSources.externalWorld && input.sourceId!==undefined && !input.chatSource
    && !/^https?:\/\//i.test(input.sourceId))return this.saveArticle(scope,input,key,input.sourceId);
  const chatReply = input.sourceKind===assetSources.chat && (input.assetKind??'creative')==='creative';
  if (chatReply && input.sourceId?.startsWith(chatSourcePrefix)) throw new DomainError(400,'CHAT_SOURCE_INVALID');
  if (input.chatSource) {
   if (!chatReply || input.sourceId!==undefined || !input.parts.raw?.trim()) throw new DomainError(400,'CHAT_SOURCE_INVALID');
   const {threadId,messageId}=input.chatSource;
   await assertScope(this.pool,scope);
   await verifyHuoxReply(this.config?.agentBaseUrl,scope,threadId,messageId);
   const sourceId=chatSourceId(input.chatSource);
   return transaction(this.pool,async tx=>{
    await assertScope(tx,scope);
    // Serialize even different request keys, then re-read in a fresh READ COMMITTED snapshot.
    await lock(tx,`chat-asset:${scope.userId}:${sourceId}`);
    const {rows:[saved]}=await tx.query<ContentAssetRow>(`SELECT * FROM content_assets
      WHERE user_id=$1 AND source_kind='ai_chat' AND asset_kind='creative' AND source_id=$2 FOR SHARE`,
     [scope.userId,sourceId]);
    // Check before idempotency replay so a deleted asset never appears saved.
    if(saved?.state==='deleted')throw new DomainError(409,'CHAT_ASSET_DELETED');
    return idempotent(tx,this.secret,scope.userId,'content-asset.create',key,input,
     ()=>saved ? this.contentAssetDto(tx,scope,saved.content_asset_id,saved)
      : this.createAssetInTransaction(tx,scope,{...input,sourceId}),86400,this.receiptCodec(tx,scope.userId));
   });
  }
  return transaction(this.pool,async tx=>{await assertScope(tx,scope);return this.createAssetInTransaction(tx,scope,input,key);});
 }

 async queryMessageAssets(scope:Scope,{threadId,messageIds}:MessageAssetsQuery){
  const sources=[...new Set(messageIds)].map(messageId=>({messageId,sourceId:chatSourceId({threadId,messageId})}));
  return transaction(this.pool,async tx=>{
   await assertScope(tx,scope);
   const {rows}=await tx.query<{source_id:string;content_asset_id:string;state:'active'|'deleted'}>(
    `SELECT source_id,content_asset_id,state FROM content_assets
     WHERE user_id=$1 AND source_kind='ai_chat' AND asset_kind='creative' AND source_id=ANY($2::text[])`,
    [scope.userId,sources.map(item=>item.sourceId)]);
   const bySource=new Map(rows.map(row=>[row.source_id,row]));
   return {threadId,items:sources.map(({messageId,sourceId})=>{
    const asset=bySource.get(sourceId);
    return {messageId,assetSave:asset
     ? {status:asset.state==='active'?'saved':'deleted',contentAssetId:asset.content_asset_id}
     : {status:'not_saved',contentAssetId:null}};
   })};
  });
 }
 private async createAssetInTransaction(tx:pg.PoolClient,scope:Scope,input:CreateAssetInput,key?:string,processingMode?:'manual'|'auto'|'video'){
  await this.lockTree(tx,scope.userId,true);
  checkContentAssetParts(input.parts,'input');
  const sourceKind=input.sourceKind;
  const assetKind=assetKindForCreate(sourceKind,input.assetKind);
  if (!processingMode) await this.resourceClaims?.ensure(tx,scope,undefined,(input.resourceRefs??[]).filter(ref=>ref.usage!=='inline-image').map(ref=>ref.resourceId),undefined,undefined,sourceKind);
  const prepared=await normalizeOwnedImageParts(tx,scope,input.parts,this.config,this.resourceClaims,undefined,assetKind==='link',sourceKind);
  const normalized={...input,parts:prepared.parts,imageOrigins:prepared.imageOrigins};
  return idempotent(tx,this.secret,scope.userId,'content-asset.create',key,normalized,async()=>{
   const canonicalParts=restoreOwnedImageParts({},prepared);
   checkContentAssetParts(canonicalParts,'create');
   await this.assertActiveFolder(tx, scope.userId, input.folderId ?? null);
   const id=randomUUID(),rid=randomUUID();
   const raw=canonicalParts.raw??'';
   const photos=assetKind==='image' ? uploadedNoteImages(raw) : [];
   const originals=assetKind==='image' ? [
    ...(input.resourceRefs??[]).filter(ref=>ref.usage==='original' && (ref.anchor==null || ref.anchor==='raw'))
     .map(ref=>({...ref,anchor:null})),
    ...photos.map(({resourceId,alt})=>({resourceId,alt,usage:'original'})),
   ] : [];
   const initialOutline = !processingMode && ['creative','audio','file'].includes(assetKind);
   const contentStatus:ContentStatus=processingMode==='video'?'processing':input.processingStatus??(canonicalParts.raw?.trim()||originals.length?'ready':'draft');
   await tx.query(
    'INSERT INTO content_assets(content_asset_id,user_id,title,source_kind,source_id,content_asset_revision_id,etag,folder_id,asset_kind,processing_status,initial_outline_pending) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)',
    [id,scope.userId,input.title.trim(),sourceKind,input.sourceId??null,rid,etag(id,1),input.folderId??null,assetKind,contentStatus,initialOutline],
   );
   await syncContentAssetRefs(tx,scope,id,canonicalParts,input.resourceRefs,originals);
   const rawRevisionId=randomUUID();
   for(const part of parts){
    const text=canonicalParts[part]??'',partRevisionId=part==='raw'?rawRevisionId:randomUUID();
    const document=assetKind==='file' && part==='raw'
      ? await saveEditedFileDocument(tx,this.config,scope.userId,id,text) : undefined;
    await tx.query('INSERT INTO content_asset_parts(part_revision_id,content_asset_id,part,revision,content_markdown,content_sha256,file_document_id) VALUES($1,$2,$3,1,$4,$5,$6)',
      [partRevisionId,id,part,document?'':text,sha(text),document?.id??null]);
   }
   await advanceContentCursor(tx,scope.userId,'content_asset',id,'created',false,rid,1,null,null);
   if (photos.length) {
    await enqueueImageInterpretation(tx,scope,id,rid,rawRevisionId,photos.map(photo=>photo.resourceId));
   } else if (initialOutline) {
    const hasRaw = Boolean(raw.trim());
    const original = assetKind === 'file' ? await fileOriginal(tx, scope.userId, id, rawRevisionId) : undefined;
    const shared=assetKind==='file' ? await this.bindSharedOriginal(tx,scope,id,original) : undefined;
    if (!shared && assetKind==='file')
     await tx.query('UPDATE content_assets SET initial_outline_pending=false WHERE content_asset_id=$1 AND user_id=$2',[id,scope.userId]);
    else if (!shared && hasRaw) await enqueueInitialOutline(tx, scope, id, rawRevisionId, raw);
   }
   const originalAudio = assetKind === 'audio' && contentStatus === 'draft' && (processingMode === 'auto' || (!processingMode && this.audioTranscription))
    ? await originalAudioResource(tx, scope.userId, id) : undefined;
   if (processingMode === 'auto') {
    if (!originalAudio) throw new DomainError(409,'RECORDING_UPLOAD_MISMATCH');
    const status = await enqueueRecordingTranscription(tx, scope, {
     assetId: id, resourceId: originalAudio, rawRevisionId, language: 'auto',
    }, this.audioTranscription);
    await tx.query('UPDATE content_assets SET processing_status=$2 WHERE content_asset_id=$1',[id,status]);
   } else if (originalAudio && this.audioTranscription) {
    await tx.query("UPDATE content_assets SET processing_status='processing' WHERE content_asset_id=$1",[id]);
    await this.audioTranscription.enqueue(tx,scope,{assetId:id,resourceId:originalAudio,rawRevisionId});
   } else if (!processingMode) {
    await this.indexContentAsset(tx,scope,id);
   }
   return this.contentAssetDto(tx,scope,id);
  },86400,this.receiptCodec(tx,scope.userId));
 }
 async saveImageInterpretation(tx:pg.PoolClient, scope:Scope,
  input:{assetId:string;rawRevision:string;resourceIds:string[]}, texts:string[]) {
  await this.lockTree(tx,scope.userId,true);
  const asset=await this.findContentAsset(tx,scope,input.assetId,'FOR UPDATE OF asset');
  if (!asset || asset.state!=='active' || asset.asset_kind!=='image') return 'superseded';
  const {rows:[part]}=await tx.query<{content_markdown:string}>(`SELECT content_markdown FROM content_asset_parts
    WHERE content_asset_id=$1 AND part='raw' AND part_revision_id=$2`,[input.assetId,input.rawRevision]);
  if (!part) return 'superseded';
  const gallery=await readPhotoGallery(tx,scope.userId,input.assetId);
  if (input.resourceIds.length!==texts.length || input.resourceIds.some(id=>!gallery.ids.has(id))) return 'superseded';
  const raw=part.content_markdown;
  const images=uploadedNoteImages(raw);
  if (raw && (images.length!==texts.length || images.some((image,i)=>image.resourceId!==input.resourceIds[i]))) return 'superseded';
  // A queued job from the gallery-only writer can still have its initial empty revision.
  // Never reconstruct photos on read or after a user edit.
  const photos=raw ? images.map(image=>raw.slice(image.nodeStart,image.nodeEnd))
   : input.resourceIds.map(id=>kbImageTag(id,gallery.originals.find(ref=>ref.resourceId===id)?.alt??''));
  const content=imageNoteMarkdown(photos,texts);
  if (content===undefined) return 'failed';
  try { checkContentAssetParts({raw:content}); }
  catch (error) {
   if (error instanceof DomainError && error.code==='CONTENT_ASSET_CONTENT_TOO_LARGE') return 'failed';
   throw error;
  }
  let writeEventId: string | undefined;
  const saved = await this.updateAssetInTransaction(tx,scope,input.assetId,{parts:{raw:content}},asset.etag,undefined,undefined,
    eventId=>{writeEventId=eventId;});
  if (this.config?.assetGraphEnabled && writeEventId)
   await markGraphSource(tx,scope,writeEventId,{part:'raw',version:saved.parts.raw!.partRevisionId});
  await enqueueAssetTitle(tx,scope,input.assetId);
  return 'succeeded';
 }
 async saveExtractedFileText(tx:pg.PoolClient, scope:Scope, input:FileExtractionInput, text:string) {
  await this.lockTree(tx,scope.userId,true);
  const asset = await this.findContentAsset(tx,scope,input.assetId,'FOR UPDATE OF asset');
  if (!asset?.initial_outline_pending || asset.asset_kind!=='image') return 'superseded';
  const current = await fileOriginal(tx,scope.userId,input.assetId,input.rawRevision,input.resourceId);
  if (current?.resourceId !== input.resourceId || current.objectKey !== input.objectKey || current.objectVersion !== input.objectVersion) return 'superseded';
  if (!text.trim() || text.includes('\0')) return text.trim() ? 'failed' : 'no_text';
  text=current.raw+'\n\n'+plainText(text.trim());
  try { checkContentAssetParts({raw:text}); }
  catch (error) {
   if (error instanceof DomainError && error.code==='CONTENT_ASSET_CONTENT_TOO_LARGE') return 'failed';
   throw error;
  }
  await this.updateAssetInTransaction(tx,scope,input.assetId,{parts:{raw:text}},asset.etag,undefined);
  return 'succeeded';
 }
 async updateContentAsset(scope:Scope,id:string,input:{title?:string;folderId?:string|null;parts?:Record<string,string>;resourceRefs?:ContentAssetResourceRef[]},ifMatch:string,key:string){
  return transaction(this.pool,async tx=>{
   await assertScope(tx,scope);
   return this.updateAssetInTransaction(tx,scope,id,input,ifMatch,{key});
  });
 }
 async startInsight(scope: Scope, assetId: string, key: string) {
  const id = assetId.toLowerCase();
  return transaction(this.pool, async tx => {
   await assertScope(tx, scope);
   // Even a replay must be authorized against the current asset.
   const asset = await this.findContentAsset(tx, scope, id, 'FOR UPDATE OF asset');
   if (asset?.state !== 'active') throw new DomainError(404, 'CONTENT_ASSET_NOT_FOUND');
   return idempotent(tx, this.secret, scope.userId, 'content-asset.insight', key, {id},
    () => enqueueInsight(tx, scope, id, this.config));
  });
 }

 // Called under the task lease, in the same transaction as the successful run.
 async saveInsight(tx: pg.PoolClient, userId: string, input: InsightInput, markdown: string) {
  const id = input.assetId;
  await checkInsightInput(tx, userId, input,this.config);
  const asset = (await this.findContentAsset(tx, {userId}, id))!;
  await tx.query(`INSERT INTO content_asset_parts(part_revision_id,content_asset_id,part,revision,content_markdown,content_sha256)
    VALUES($1,$2,'germination',1,$3,$4) ON CONFLICT(content_asset_id,part) DO UPDATE
    SET part_revision_id=excluded.part_revision_id,revision=content_asset_parts.revision+1,
        content_markdown=excluded.content_markdown,content_sha256=excluded.content_sha256,updated_at=now()`,
   [randomUUID(), id, markdown, sha(markdown)]);
  await advanceContentAssetMetadataRevision(tx, userId, id, asset);
 }

 async selectOutline(scope: Scope, id: string, runId: string, ifMatch: string, key: string) {
  return transaction(this.pool, async tx => {
   await assertScope(tx, scope);
   return idempotent(tx, this.secret, scope.userId, 'content-asset.outline-select', key, {id,runId,ifMatch},
    () => this.adoptOutline(tx, scope, id, runId, ifMatch),86400,this.receiptCodec(tx,scope.userId));
  });
 }

 async autoSelectOutline(tx: pg.PoolClient, scope: Scope, id: string, runId: string, outlineRevision: string | null) {
  await this.adoptOutline(tx, scope, id, runId, undefined, outlineRevision);
 }

 private async adoptOutline(tx: pg.PoolClient, scope: Scope, id: string, runId: string,
   ifMatch: string | undefined, outlineRevision?: string | null) {
  const {rows:[run]} = await tx.query<{id:string; source_revision:string; result_text:string}>(
   `SELECT id,source_revision,result_text FROM ai_template_runs
    WHERE id=$1 AND user_id=$2 AND content_asset_id=$3 AND scene_key='content_asset_outline'
    AND state='succeeded'`, [runId,scope.userId,id]);
  if (!run) throw new DomainError(404,'AI_TEMPLATE_RUN_NOT_FOUND');
  return this.updateAssetInTransaction(tx,scope,id,{parts:{outline:run.result_text}},ifMatch,undefined,
   {runId:run.id,rawRevision:run.source_revision,outlineRevision});
 }
 private async updateAssetInTransaction(tx:pg.PoolClient,scope:Scope,id:string,input:{title?:string;folderId?:string|null;parts?:Record<string,string>;resourceRefs?:ContentAssetResourceRef[]},ifMatch:string|undefined,edit:{key:string}|undefined,selection?:{runId:string;rawRevision:string;outlineRevision?:string|null},onWriteEvent?:(id:string)=>void){
   await this.lockTree(tx,scope.userId,true);
   checkContentAssetParts(input.parts??{},'input');
   // Existing image pins can survive a partial body edit. Serialize their writes
   // before the contentAsset row, just like new upload claims; title-only edits need neither.
   const updatesRefs=input.parts!==undefined||input.resourceRefs!==undefined;
   if (this.resourceClaims && updatesRefs && (await tx.query(
    `SELECT 1 FROM content_asset_resource_refs r JOIN content_assets asset ON asset.content_asset_id=r.content_asset_id
     WHERE r.content_asset_id=$1 AND asset.user_id=$2 LIMIT 1`, [id,scope.userId],
   )).rowCount) await this.resourceClaims.lockAccount(tx,scope);
   await this.resourceClaims?.ensure(tx,scope,undefined,(input.resourceRefs??[]).filter(ref=>ref.usage!=='inline-image').map(ref=>ref.resourceId));
   // Normalize before the idempotency digest and before comparing revisions.
   const assetKind = input.parts && (await this.findContentAsset(tx,scope,id))?.asset_kind;
   const prepared=await normalizeOwnedImageParts(tx,scope,input.parts??{},this.config,this.resourceClaims,undefined,assetKind==='link');
   const normalized={...input,...(input.parts?{parts:prepared.parts}:{}),imageOrigins:prepared.imageOrigins};
   return idempotent(tx,this.secret,scope.userId,'content-asset.update',edit?.key,{id,input:normalized,ifMatch},async()=>{
    const asset=await this.findContentAsset(tx,scope,id,'FOR UPDATE OF asset');
    if(!asset||asset.state!=='active')throw new DomainError(404,'CONTENT_ASSET_NOT_FOUND');
    if(selection?.outlineRevision === undefined && asset.etag!==ifMatch)throw new DomainError(412,'CONTENT_ASSET_REVISION_MISMATCH');
    if (asset.asset_kind==='audio' && asset.processing_status==='ready' && Object.hasOwn(input.parts??{},'raw')) {
     const original=await originalAudioResource(tx,scope.userId,id);
     if (original && await findAudioTranscript(tx,id,scope.userId,original,false))
      throw new DomainError(409,'TRANSCRIPT_SEGMENT_EDIT_REQUIRED');
    }
    if (input.folderId !== undefined) await this.assertActiveFolder(tx, scope.userId, input.folderId);
    const previous=(await tx.query<{part:string;part_revision_id:string;revision:number;content_markdown:string;file_document_id:string|null;pending_file_document_id:string|null}>(
      'SELECT part,part_revision_id,revision,content_markdown,file_document_id,pending_file_document_id FROM content_asset_read_parts WHERE content_asset_id=$1',[id])).rows;
    for (const row of previous) if (row.file_document_id) row.content_markdown=await filePartBody(tx,this.config,scope.userId,row);
    if (selection) {
     if (previous.find(p => p.part === 'raw')?.part_revision_id !== selection.rawRevision)
      throw new DomainError(409,'AI_TEMPLATE_SOURCE_CHANGED');
     const outline = previous.find(p => p.part === 'outline');
     if (selection.outlineRevision !== undefined &&
         (!selection.outlineRevision || asset.selected_outline_run_id || outline?.content_markdown ||
          (outline?.part_revision_id ?? null) !== selection.outlineRevision))
      return this.contentAssetDto(tx,scope,id,asset);
    }
    const complete=Object.fromEntries(previous.map(p=>[p.part,p.content_markdown]));
    const canonicalParts=restoreOwnedImageParts(complete,prepared);
    const changed=Object.entries(canonicalParts).filter(([part,text])=>complete[part]!==text);
    checkContentAssetParts(Object.fromEntries(changed));
    if (asset.asset_kind==='file' && Object.hasOwn(input.parts??{},'raw')
      && previous.some(row=>row.part==='raw'&&row.pending_file_document_id) && !changed.some(([part])=>part==='raw'))
      changed.push(['raw',canonicalParts.raw??'']);
    // Pin the original gallery before any body edit can remove its inline references.
    const gallery=updatesRefs && asset.asset_kind==='image' ? await readPhotoGallery(tx,scope.userId,id) : undefined;
    if (edit) for (const [part,text] of Object.entries(canonicalParts)) {
     if (part!=='raw' && part!=='outline') continue;
     assertNoAddedImages(complete[part]??'',text);
    }
    const outlineChanged = changed.some(([part]) => part === 'outline');
    // Manual changes keep the adopted template as provenance. Only explicit adoption switches it.
    const selectedRunId = selection?.runId ?? asset.selected_outline_run_id;
    // Different runs can produce identical Markdown. Selection changes still advance both revisions.
    if (selection && selectedRunId !== asset.selected_outline_run_id && !outlineChanged)
     changed.push(['outline',canonicalParts.outline!]);
    Object.assign(complete,canonicalParts);
    const pendingAudio=asset.asset_kind==='audio' && asset.processing_status==='processing';
    const previousAudio=pendingAudio && input.resourceRefs ? await originalAudioResource(tx,scope.userId,id) : undefined;
    if (asset.source_kind===RECORDER_SOURCE_KIND && input.resourceRefs) {
     const originals=input.resourceRefs.filter(ref=>ref.usage==='original');
     if(originals.length!==1 || originals[0]!.resourceId.toLowerCase()!==await originalAudioResource(tx,scope.userId,id))
      throw new DomainError(409,'RECORDING_ORIGINAL_IMMUTABLE');
    }
    if (asset.asset_kind === 'audio' && asset.source_id && input.resourceRefs) await preserveVideoRefs(tx,id,input.resourceRefs);
    let rawRevision = previous.find(p => p.part==='raw')?.part_revision_id;
    const trackFile = asset.asset_kind === 'file' && input.resourceRefs !== undefined;
    const previousFile = trackFile && rawRevision
     ? await fileOriginal(tx, scope.userId, id, rawRevision, undefined, false) : undefined;
    const originals=gallery?.legacy && input.parts?.raw===undefined ? undefined : gallery?.originals;
    const refsChanged=updatesRefs?await syncContentAssetRefs(tx,scope,id,complete,input.resourceRefs,originals):false;
    // A blank user save while interpretation is pending also supersedes the job.
    if (gallery?.originals.length && input.parts?.raw==='' && previous.find(p=>p.part==='raw')?.content_markdown===''
      && await readImageOcrStatus(tx,scope.userId,id)==='processing') changed.push(['raw','']);
    const supersedesAudio=pendingAudio && (Object.hasOwn(input.parts??{},'raw')
     || Boolean(refsChanged && input.resourceRefs && previousAudio!==await originalAudioResource(tx,scope.userId,id)));
    const title=input.title?.trim()??asset.title;
    const folderId = input.folderId === undefined ? asset.folder_id : input.folderId;
    const placementChanged = folderId !== asset.folder_id;
    if(!changed.length&&!refsChanged&&title===asset.title&&!placementChanged&&!supersedesAudio)return this.contentAssetDto(tx,scope,id);
    const v=Number(asset.content_asset_revision)+1,rid=randomUUID();
    // A real body edit or replacement of its original adopts the existing processing lifecycle.
    const promoteDefault=asset.default_asset_unedited && (changed.length>0 || refsChanged);
    if(promoteDefault && !changed.some(([part])=>part==='raw'))changed.push(['raw',complete.raw??'']);
    await tx.query('UPDATE content_assets SET title=$2,content_asset_revision=$3,content_asset_revision_id=$4,etag=$5,folder_id=$6,selected_outline_run_id=$7,default_asset_unedited=CASE WHEN $8 THEN false ELSE default_asset_unedited END,updated_at=now() WHERE content_asset_id=$1',
     [id,title,v,rid,etag(id,v),folderId,selectedRunId,promoteDefault]);
    if (selection?.outlineRevision !== undefined && !edit && changed.every(([part]) => part === 'outline')
      && !refsChanged && title === asset.title && !placementChanged)
      await advanceTitleAfterAutoOutline(tx,scope.userId,id,asset.content_asset_revision_id,rid);
    for(const [part,text] of changed){
     const revision=Number(previous.find(p=>p.part===part)?.revision??0)+1,partRevisionId=randomUUID();
     if (part==='raw') rawRevision=partRevisionId;
     const document=asset.asset_kind==='file' && part==='raw'
       ? await saveEditedFileDocument(tx,this.config,scope.userId,id,text) : undefined;
     await tx.query(`INSERT INTO content_asset_parts(part_revision_id,content_asset_id,part,revision,content_markdown,content_sha256,file_document_id)
       VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(content_asset_id,part) DO UPDATE SET part_revision_id=EXCLUDED.part_revision_id,
       revision=EXCLUDED.revision,content_markdown=EXCLUDED.content_markdown,content_sha256=EXCLUDED.content_sha256,
       file_document_id=EXCLUDED.file_document_id,pending_file_document_id=NULL,shared_default_version_id=NULL,updated_at=now()`,
       [partRevisionId,id,part,revision,document?'':text,sha(text),document?.id??null]);
     }
    const rawChanged=changed.some(([part])=>part==='raw');
    if (asset.initial_outline_pending && rawRevision) {
     if (rawChanged && asset.asset_kind === 'creative') {
      await enqueueInitialOutline(tx,scope,id,rawRevision,complete.raw ?? '');
     }
    }
    let sharedBinding: Awaited<ReturnType<ContentAssetService['bindSharedOriginal']>>;
    if (trackFile && refsChanged && rawRevision) {
     const original = await fileOriginal(tx, scope.userId, id, rawRevision, undefined, false);
     const newOriginal = original && (original.resourceId !== previousFile?.resourceId || original.objectVersion!==previousFile?.objectVersion);
     const supported = newOriginal && isDocumentImport(original.fileName);
     if (newOriginal && (supported || (asset.initial_outline_pending && !complete.raw?.trim()))) {
      sharedBinding=await this.bindSharedOriginal(tx,scope,id,original);
      if (!sharedBinding && asset.initial_outline_pending) {
       await tx.query('UPDATE content_assets SET initial_outline_pending=false WHERE content_asset_id=$1', [id]);
      }
     } else if (!original) {
      await tx.query("UPDATE content_asset_parts SET pending_file_document_id=NULL WHERE content_asset_id=$1 AND part='raw'",[id]);
      await tx.query("UPDATE content_assets SET initial_outline_pending=false,processing_status=$2 WHERE content_asset_id=$1",
        [id,complete.raw?.trim()?'ready':'draft']);
     }
    }
    if((rawChanged||supersedesAudio)&&!sharedBinding){
     const contentStatus:ContentStatus=complete.raw?.trim()||gallery?.originals.length?'ready':'draft';
     // Older image jobs were created with the first-outline flag set.
     await tx.query(`UPDATE content_assets a SET processing_status=$2,
       initial_outline_pending=CASE WHEN asset_kind='image' OR ($3::boolean AND (${documentImportSql('a')} OR asset_kind='file')) THEN false ELSE initial_outline_pending END
       WHERE content_asset_id=$1`,[id,contentStatus,rawChanged]);
    }
    const receipt = await advanceContentCursor(tx,scope.userId,'content_asset',id,'updated',false,rid,v,asset.content_asset_revision_id,Number(asset.content_asset_revision));
    onWriteEvent?.(receipt.eventId);
    if ((!asset.default_asset_unedited||promoteDefault) && selection && selection.runId !== asset.selected_outline_run_id && this.config?.assetGraphEnabled
      && acceptsGraphOutline(asset.asset_kind)) {
     await markGraphSource(tx,scope,receipt.eventId,{part:'outline',version:selection.runId});
    }
    if(rawChanged||sharedBinding||promoteDefault)await this.indexContentAsset(tx,scope,id);
    else if(this.config?.kb.contentAssetEnabled)await new ContentAssetIndexService(this.pool,this.config).scheduleMetadataRefresh(tx,scope,id);
    return this.contentAssetDto(tx,scope,id);
   },86400,this.receiptCodec(tx,scope.userId));
 }
 async moveContentAssets(scope: Scope, folderId: string | null, contentAssets: Array<{contentAssetId:string;etag:string}>, key: string) {
  return transaction(this.pool, async tx => {
   await assertScope(tx,scope);

   await this.lockTree(tx,scope.userId,true);
   return idempotent(tx,this.secret,scope.userId,'content-asset.batch-move',key,{folderId,contentAssets},async()=>{
    await this.assertActiveFolder(tx,scope.userId,folderId);
    const receipts = [];
    for(const item of contentAssets){
     const contentAsset=await this.findContentAsset(tx,scope,item.contentAssetId,'FOR UPDATE OF asset');
     if(!contentAsset||contentAsset.state!=='active'){
      receipts.push({contentAssetId:item.contentAssetId,status:'not_found'});
      continue;
     }
     if(contentAsset.etag!==item.etag){
      receipts.push({contentAssetId:item.contentAssetId,status:'conflict'});
      continue;
     }
     const version=Number(contentAsset.content_asset_revision)+1,revisionId=randomUUID(),nextEtag=etag(item.contentAssetId,version);
     await tx.query('UPDATE content_assets SET content_asset_revision=$2,content_asset_revision_id=$3,etag=$4,folder_id=$5,updated_at=now() WHERE content_asset_id=$1',
      [item.contentAssetId,version,revisionId,nextEtag,folderId]);
     await advanceContentCursor(tx,scope.userId,'content_asset',item.contentAssetId,'moved',false,revisionId,version,contentAsset.content_asset_revision_id,Number(contentAsset.content_asset_revision));
     if(this.config?.kb.contentAssetEnabled)await new ContentAssetIndexService(this.pool,this.config).scheduleMetadataRefresh(tx,scope,item.contentAssetId);
     receipts.push({contentAssetId:item.contentAssetId,status:'moved',etag:nextEtag});
    }
    return {contentAssets:receipts};
   });
  });
 }
 async contentAssetPart(scope: Scope, id: string, part: string) {
  checkPart(part);
  const cached = await this.readCache?.prepare(scope,`parts:${part}`,id,isSavedParts);
  return transaction(this.pool, async tx => {
   await assertScope(tx,scope);
   const asset = await this.findContentAsset(tx,scope,id,'FOR SHARE OF asset',Boolean(cached));
   if (!asset || asset.state !== 'active') throw new DomainError(404,'CONTENT_ASSET_NOT_FOUND');
   const [row] = await this.savedParts(tx,scope.userId,asset,[part],cached);
   if (!row && part === 'raw') throw new DomainError(404,'CONTENT_ASSET_PART_NOT_FOUND');
   const value = {
    contentAssetId:asset.content_asset_id, part, etag:asset.etag,
    partRevisionId:row?.part_revision_id ?? `absent-${asset.content_asset_id}-${part}`,
    contentMarkdown:row?.content_markdown ?? '', contentSha256:row?.content_sha256 ?? sha(''),
   };
   if (part === 'raw') return value;
   const hasText = Boolean(value.contentMarkdown.trim());
   if (part === 'germination') {
    const state = await readGerminationStatus(tx,scope.userId,asset.content_asset_id,hasText);
    return {...value,title:contentAssetPartTitles.germination,...state};
   }
   const state = await readOutlineStatus(tx,scope.userId,asset,hasText);
   const selection = await this.outlineSelection(tx,scope.userId,asset);
   const title = await this.outlineTitle(tx,selection) ?? contentAssetPartTitles.outline;
   return {...value,title,...state};
  });
 }
 async readForChat(scope: Scope, id: string, request:FileReadRequest = {}) {
  return transaction(this.pool, async tx => {
   await assertScope(tx, scope);
   const asset = await this.findContentAsset(tx, scope, id, 'FOR SHARE OF asset');
   if (asset?.state !== 'active') throw new DomainError(404, 'CONTENT_ASSET_NOT_FOUND');
   const file=asset.asset_kind==='file';
   const {rows: [raw]} = await tx.query<{part_revision_id:string;has_text:boolean;file_document_id:string|null}>(`
    SELECT p.part_revision_id,p.file_document_id,(p.file_document_id IS NOT NULL OR p.content_markdown ~ '[^[:space:]]') AS has_text
    FROM content_asset_read_parts p WHERE p.content_asset_id=$1 AND p.part='raw'`, [id]);
   const state = await readDocumentImportStatus(tx, scope.userId, asset, raw?.part_revision_id);
   if (state === 'processing') throw new DomainError(409, 'CONTENT_ASSET_BODY_PROCESSING');
   if (state === 'failed') throw new DomainError(409, 'CONTENT_ASSET_BODY_FAILED');
   if (!raw?.has_text) throw new DomainError(409, 'CONTENT_ASSET_BODY_UNAVAILABLE');
   const identity={contentAssetId:asset.content_asset_id,title:asset.title,partRevisionId:raw.part_revision_id};
   if (file && raw.file_document_id) return {...identity,...await readFileIntent(this.config,await readyFileDocument(tx,scope.userId,raw.file_document_id),request)};
   if (file && !asset.default_asset_unedited) throw new DomainError(409,'FILE_DOCUMENT_NOT_PUBLISHED');
   if (request.mode) throw new DomainError(400,'FILE_DOCUMENT_READ_UNSUPPORTED');
   const {rows:[prefix]}=await tx.query<ChatTextPrefix & { imageMarkdown: string | null }>(`SELECT ${chatTextPrefixSql('p.content_markdown')},
     CASE WHEN $2 AND p.content_markdown ~* '<kbimage' THEN p.content_markdown END AS "imageMarkdown"
     FROM content_asset_read_parts p WHERE p.content_asset_id=$1 AND p.part='raw'`,[id,asset.asset_kind==='creative']);
   if (!prefix) throw new DomainError(409,'CONTENT_ASSET_BODY_UNAVAILABLE');
   const sourceParts = prefix.imageMarkdown ? chatImageSource(asset.title, prefix.imageMarkdown) : undefined;
   return {...identity,...chatTextReceipt(prefix),sourceParts};
  });
 }
 private async transitionContentAsset(tx:pg.PoolClient,scope:Scope,asset:ContentAssetStateRow,restore:boolean){
  const id=asset.content_asset_id,version=Number(asset.content_asset_revision)+1,revisionId=randomUUID();
  if(restore&&this.config?.manticore){
   const {rows:[pending]}=await tx.query<{pending_file_document_id:string|null}>(
     "SELECT pending_file_document_id FROM content_asset_parts WHERE content_asset_id=$1 AND part='raw'",[id]);
   if(pending?.pending_file_document_id){
    const document=await findFileDocument(tx,scope.userId,pending.pending_file_document_id);
    if(isReadyFileDocument(document))await this.attachFileDocument(tx,scope,id,document);
   }
  }
  await tx.query(`UPDATE content_assets SET state=$2,content_asset_revision=$3,content_asset_revision_id=$4,etag=$5,updated_at=now(),
   processing_status=CASE WHEN $2='deleted' AND asset_kind='audio' AND processing_status='processing' THEN 'draft' ELSE processing_status END
   WHERE content_asset_id=$1`,
   [id,restore?'active':'deleted',version,revisionId,etag(id,version)]);
  if(restore){
   await this.indexContentAsset(tx,scope,id);
   if(this.config?.kb.contentAssetEnabled)await new ContentAssetIndexService(this.pool,this.config).scheduleMetadataRefresh(tx,scope,id);
  }
  else if((await tx.query('SELECT 1 FROM kb_content_asset_hybrid_builds WHERE source_id=$1 LIMIT 1',[id])).rowCount){
   const taskId=randomUUID(),inputId=randomUUID();
   await tx.query('INSERT INTO task_inputs(id,user_id,body) VALUES($1,$2,$3)',[inputId,scope.userId,JSON.stringify({contentAssetId:id})]);
   await tx.query("INSERT INTO tasks(id,user_id,kind,queue,input_id,state,trace_id,max_attempts) VALUES($1,$2,'kb.content-asset-cleanup','indexing',$3,'queued',$4,$5)",[taskId,scope.userId,inputId,resolveTraceId(scope.traceId),newTaskMaxAttempts()]);
   await enqueueIntent(tx,taskId);await event(tx,taskId);
  }
  if (!restore) await tx.query(
   "UPDATE asset_graph_sources SET retire_at=now()+interval '3 minutes' WHERE user_id=$1 AND asset_id=$2 AND retire_at IS NULL",
   [scope.userId,id]);
  return advanceContentCursor(tx,scope.userId,'content_asset',id,restore?'restored':'deleted',!restore,revisionId,version,asset.content_asset_revision_id,Number(asset.content_asset_revision));
 }
 async deleteContentAsset(scope:Scope,id:string,ifMatch:string,key:string,restore=false){
  return transaction(this.pool,async tx=>{
   await assertScope(tx,scope);await this.lockTree(tx,scope.userId,true);
   return idempotent(tx,this.secret,scope.userId,restore?'content-asset.restore':'content-asset.delete',key,{id,ifMatch},async()=>{
    const contentAsset=await this.findContentAsset(tx,scope,id,'FOR UPDATE OF asset');
    if(!contentAsset)throw new DomainError(404,'CONTENT_ASSET_NOT_FOUND');
    if(contentAsset.etag!==ifMatch)throw new DomainError(412,'CONTENT_ASSET_REVISION_MISMATCH');
    return this.transitionContentAsset(tx,scope,contentAsset,restore);
   });
  });
 }

 async search(scope:Scope,input:{query:string;mode?:string;ownerKinds?:string[];contentAssetParts?:string[];folderIds?:string[];tagIds?:string[];sourceKinds?:string[];assetKinds?:AssetKind[];timeField?:'created_at'|'updated_at';contentAssetTypeIds?:string[];from?:string;to?:string;limit?:number},signal?:AbortSignal,timing=new SearchQueryTiming()){
  if(input.mode&&!['keyword','hybrid'].includes(input.mode))throw new DomainError(400,'SEARCH_MODE_INVALID');
  if(input.contentAssetParts?.some(p=>!['raw','outline','germination'].includes(p)))throw new DomainError(400,'CONTENT_ASSET_PART_INVALID');
  if(input.contentAssetTypeIds?.length)throw new DomainError(400,'SEARCH_CONTENT_ASSET_TYPE_UNSUPPORTED');
  for(const date of [input.from,input.to])if(date&&!Number.isFinite(Date.parse(date)))throw new DomainError(400,'SEARCH_DATE_INVALID');
  if(input.from&&input.to&&Date.parse(input.from)>Date.parse(input.to))throw new DomainError(400,'SEARCH_DATE_INVALID');
  const requestedMode=input.mode==='hybrid'?'hybrid':'keyword';
  if(!input.query.trim())throw new DomainError(400,'SEARCH_QUERY_EMPTY');
  if(!this.ragQuery)throw new DomainError(503,'RAG_SEARCH_UNAVAILABLE');
  const excluded=(input.ownerKinds?.length&&!input.ownerKinds.includes('content_asset'))
   ||(input.contentAssetParts?.length&&!input.contentAssetParts.includes('raw'));
  const {results:matches,contentCursor,mode=requestedMode}=await this.ragQuery.searchAssets(scope,
   excluded?undefined:{query:input.query,mode:requestedMode,topK:Math.min(30,input.limit??20),filters:input},timing,signal);
  const results=matches.map(({id,revisionId,title,updatedAt,score,staleSource,matchMode})=>({
   ownerRef:{kind:'content_asset',id},revisionId,part:'raw',path:`content-assets/${id}.md`,
   title,updatedAt:updatedAt.toISOString(),matchMode:matchMode??mode,score,staleSource,
  }));
  return {mode,queryFingerprint:sha(`${scope.userId}:${normalize(input.query)}`),keywordReadiness:'current',vectorReadiness:mode==='hybrid'?'current':'unavailable',vectorStatus:mode==='hybrid'?'ready':'unavailable',contentCursor,results};
 }
 async createContentAssetRelation(scope:Scope,id:string,input:{targetContentAssetId:string;relationType:string;rationale:string},key:string){return transaction(this.pool,async tx=>{await assertScope(tx,scope);return idempotent(tx,this.secret,scope.userId,'content-asset.relation.create',key,{id,...input},async()=>{if(!['references','supports','contradicts','related'].includes(input.relationType)||input.targetContentAssetId===id)throw new DomainError(400,'RELATION_INVALID');const ok=await tx.query("SELECT asset.content_asset_id FROM content_assets asset WHERE asset.content_asset_id=ANY($1::uuid[]) AND asset.user_id=$2 AND asset.state='active'",[[id,input.targetContentAssetId],scope.userId]);if(ok.rowCount!==2)throw new DomainError(404,'CONTENT_ASSET_NOT_FOUND');const rid=randomUUID();await tx.query('INSERT INTO content_asset_relations(relation_id,user_id,source_content_asset_id,target_content_asset_id,relation_type,rationale,etag) VALUES($1,$2,$3,$4,$5,$6,$7)',[rid,scope.userId,id,input.targetContentAssetId,input.relationType,input.rationale,`"relation-${rid}-1"`]);return {relationId:rid,relationType:input.relationType,origin:'explicit',source:{contentAssetId:id,part:'raw'},target:{contentAssetId:input.targetContentAssetId,part:'raw'},rationale:input.rationale,version:1,etag:`"relation-${rid}-1"`};});});}
 async deleteContentAssetRelation(scope:Scope,rid:string,ifMatch:string,key:string){return transaction(this.pool,async tx=>{await assertScope(tx,scope);return idempotent(tx,this.secret,scope.userId,'content-asset.relation.delete',key,{rid,ifMatch},async()=>{const r=await tx.query('DELETE FROM content_asset_relations WHERE relation_id=$1 AND user_id=$2 AND etag=$3 RETURNING relation_id,source_content_asset_id,target_content_asset_id',[rid,scope.userId,ifMatch]);if(!r.rowCount)throw new DomainError(412,'RELATION_REVISION_MISMATCH');return {eventId:randomUUID(),cursor:String((await tx.query('SELECT coalesce(next_cursor,0) c FROM account_content_state WHERE user_id=$1',[scope.userId])).rows[0]?.c??0),operationId:randomUUID(),occurredAt:new Date().toISOString(),objectKind:'content_asset_relation',objectId:rid,changeType:'deleted',tombstone:true,resourcePinDelta:{added:[],released:[]}};});});}
 async assetGraph(scope:Scope,input:AssetGraphQuery,disconnect?:AbortSignal,onConnectionWait?:(seconds:number)=>void){
  return this.graphRead(scope,1500,(tx,signal)=>readAssetGraph(tx,scope.userId,input,signal),disconnect,onConnectionWait);
 }
 async assetGraphTopology(scope:Scope,disconnect:AbortSignal,sphere = false,onConnectionWait?:(seconds:number)=>void){
  return this.graphRead(scope,5000,(tx,signal)=>readGraphTopology(tx,scope.userId,signal,sphere),disconnect,onConnectionWait);
 }
 async assetGraphAssets(scope:Scope,input:{ids?:string;q?:string},disconnect:AbortSignal){
  return this.graphRead(scope,1500,tx=>readGraphAssets(tx,scope.userId,input),disconnect);
 }
 private async graphRead<T>(scope:Scope,budgetMs:number,read:(tx:pg.PoolClient,signal:AbortSignal)=>Promise<T>,disconnect?:AbortSignal,onConnectionWait?:(seconds:number)=>void){
  const deadline=performance.now()+budgetMs;
  const timeout=AbortSignal.timeout(budgetMs);
  const signal=disconnect?AbortSignal.any([disconnect,timeout]):timeout;
  try{
   return await transaction(this.pool,async tx=>{
    await assertScope(tx,scope);
    signal.throwIfAborted();
    if(!this.config?.assetGraphEnabled)throw new DomainError(404,'ASSET_GRAPH_DISABLED');
    return read(tx,signal);
   },{signal,remainingMs:()=>Math.max(0,Math.ceil(deadline-performance.now()))},{isolation:'repeatable read',onConnectionWait});
  }catch(error){
   if(!disconnect?.aborted&&(timeout.aborted||(error as {code?:string})?.code==='57014'))
    throw new DomainError(503,'ASSET_GRAPH_UNAVAILABLE');
   throw error;
  }
 }
 async navigation(scope:Scope,map:string,input:GraphQuery={}){return transaction(this.pool,async tx=>{
  await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');await assertScope(tx,scope);
  return tagGraph(tx,scope.userId,map,input);
 });}
 async contentAssetRelations(scope:Scope,id:string){return transaction(this.pool,async tx=>{await assertScope(tx,scope);const r=await tx.query('SELECT * FROM content_asset_relations WHERE user_id=$1 AND (source_content_asset_id=$2 OR target_content_asset_id=$2) ORDER BY created_at',[scope.userId,id]);return {items:r.rows.map(x=>({relationId:x.relation_id,relationType:x.relation_type,origin:x.origin,source:{contentAssetId:x.source_content_asset_id,part:'raw'},target:{contentAssetId:x.target_content_asset_id,part:'raw'},rationale:x.rationale,version:x.version,etag:x.etag}))};});}
}
