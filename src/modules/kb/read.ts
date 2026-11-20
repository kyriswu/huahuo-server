import type pg from 'pg';
import { assertScope, transaction, type Scope } from '../identity/store.js';
import { tablesFor, type IndexMode, type KbBuild } from './types.js';

export { sourceContent } from './repository.js';

export interface KbBuildFilters {
  documentKey?: string;
  workspaceId?: string;
  filters?: {
    folderIds?: string[];
    tagIds?: string[];
    sourceKinds?: string[];
    from?: string;
    to?: string;
  };
}

export interface KbPublishedBuild extends KbBuild {
  cursor_created_at: string;
}

export interface KbPublishedChunk {
  build_id: string;
  point_id: string;
  ordinal: number;
  source_start: number;
  source_end: number;
  content_hash: string;
  chunk_count: number;
}

interface BuildLookup {
  sourceType: 'note' | 'file';
  input: KbBuildFilters;
  limit: number;
  cursor?: { createdAt: string; id: string };
  buildIds?: string[];
}

export interface KbChunkCursor {
  buildId: string;
  ordinal: number;
}

interface ChunkLookup {
  mode: IndexMode;
  buildIds: string[];
  limit: number;
  cursor?: KbChunkCursor;
}

export async function listPublishedBuilds(
  pool: pg.Pool, scope: Scope, { sourceType, input, limit, cursor, buildIds }: BuildLookup,
): Promise<KbPublishedBuild[]> {
  const { builds } = tablesFor(sourceType === 'note' ? 'note-hybrid' : 'document-keyword');
  return transaction(pool, async tx => {
    await assertScope(tx, scope);
    const values: unknown[] = [
      scope.userId, sourceType === 'note' ? ['note'] : ['file', 'text'], input.documentKey ?? null, input.workspaceId ?? null,
      cursor?.createdAt ?? null, cursor?.id ?? null, buildIds ?? null, buildIds?.length ?? limit,
    ];
    let sourceJoin = sourceType === 'note' ? `JOIN notes n ON n.note_id=b.source_id AND n.workspace_id=b.workspace_id AND n.state='active' AND n.processing_status='ready'
     JOIN note_parts p ON p.note_id=n.note_id AND p.part='raw' AND p.part_revision_id::text=b.source_revision`
      : `LEFT JOIN rag_ingestion_versions v ON b.source_type='file' AND v.id=b.source_id AND v.user_id=b.user_id AND v.workspace_id=b.workspace_id AND v.content_hash=b.source_revision AND v.active AND v.deleted_at IS NULL AND v.status='SUCCEEDED'
      LEFT JOIN text_ingestion_jobs j ON b.source_type='text' AND j.id=b.source_id AND j.created_by=b.user_id AND j.workspace_id=b.workspace_id AND j.content_hash=b.source_revision AND j.ingest_status='success'`;
    if (sourceType === 'note') {
      const { folderIds, tagIds, sourceKinds, from, to } = input.filters ?? {};
      if (folderIds?.length) sourceJoin += ` AND n.folder_id=ANY($${values.push(folderIds)}::uuid[])`;
      if (sourceKinds?.length) sourceJoin += ` AND n.source_kind=ANY($${values.push(sourceKinds)}::text[])`;
      if (tagIds?.length) sourceJoin += ` AND EXISTS(SELECT 1 FROM note_tags nt JOIN asset_tags at ON at.tag_id=nt.tag_id AND at.workspace_id=b.workspace_id WHERE nt.note_id=n.note_id AND nt.tag_id=ANY($${values.push(tagIds)}::uuid[]))`;
      if (from) sourceJoin += ` AND n.updated_at >= $${values.push(from)}::timestamptz`;
      if (to) sourceJoin += ` AND n.updated_at <= $${values.push(to)}::timestamptz`;
    }
    return (await tx.query<KbPublishedBuild>(`SELECT b.*,to_char(b.created_at,'YYYY-MM-DD HH24:MI:SS.USOF') AS cursor_created_at${sourceType === 'note' ? ',n.note_revision_id::text AS note_revision_id' : ''} FROM ${builds} b JOIN workspaces w ON w.id=b.workspace_id AND w.user_id=b.user_id AND w.state='ready'
     ${sourceJoin} WHERE b.user_id=$1 AND b.source_type=ANY($2::text[]) AND ($3::text IS NULL OR b.source_id::text=$3)
     AND ($4::uuid IS NULL OR b.workspace_id=$4) AND ($5::timestamptz IS NULL OR (b.created_at,b.id)<($5::timestamptz,$6::uuid))
     AND ($7::uuid[] IS NULL OR b.id=ANY($7::uuid[])) ${sourceType === 'file' ? 'AND (v.id IS NOT NULL OR j.id IS NOT NULL)' : ''}
     AND b.published AND b.status='ready' ORDER BY b.created_at DESC,b.id DESC LIMIT $8`, values)).rows;
  });
}

export async function listPublishedChunks(
  pool: pg.Pool, scope: Scope, { mode, buildIds, limit, cursor }: ChunkLookup,
): Promise<KbPublishedChunk[]> {
  const tables = tablesFor(mode);
  return transaction(pool, async tx => {
    await assertScope(tx, scope);
    return (await tx.query<KbPublishedChunk>(`SELECT c.*,b.chunk_count FROM ${tables.chunks} c JOIN ${tables.builds} b ON b.id=c.build_id
    WHERE c.build_id=ANY($1::uuid[]) AND b.user_id=$2 AND b.published AND b.status='ready' AND c.index_status='ready'
    AND ($3::uuid IS NULL OR (c.build_id,c.ordinal)>($3::uuid,$4::integer))
    ORDER BY c.build_id,c.ordinal LIMIT $5`, [buildIds, scope.userId, cursor?.buildId ?? null, cursor?.ordinal ?? null, limit])).rows;
  });
}
