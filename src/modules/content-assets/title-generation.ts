import { randomUUID } from 'node:crypto';
import MarkdownIt from 'markdown-it';
import type pg from 'pg';
import { type TaskScope } from '../identity/store.js';
import { enqueueIntent, event, newTaskMaxAttempts, titleGenerationKind } from '../tasks/model.js';
import { replaceContentAssetImages } from './content-asset-word-count.js';

export interface TitleInput { assetId: string; rawRevision: string; assetRevision: string; title: string;
  sessionId?: string; authMethod?: TaskScope['authMethod']; text: string }

const markdown = new MarkdownIt({ html: true });
export function titleSource(raw: string) {
  const pieces: string[] = [];
  for (const block of markdown.parse(replaceContentAssetImages(raw, ''), {})) {
    if (block.type === 'fence' || block.type === 'code_block') pieces.push(block.content);
    if (block.type !== 'inline') continue;
    for (const token of block.children ?? []) {
      if (token.type === 'text' || token.type === 'code_inline') pieces.push(token.content);
      if (token.type === 'softbreak' || token.type === 'hardbreak') pieces.push('\n');
    }
    pieces.push('\n');
  }
  const text = pieces.join('').replace(/(?:https?:\/\/|asset:\/\/)[^\s<>]+/giu, '').trim();
  if (!/[\p{L}\p{N}]/u.test(text)) return '';
  // Leave room for the JSON envelope in task_inputs' 10,000-character limit,
  // including escaped control characters and quotes.
  let bounded = text.slice(0, 8_000).replace(/[\uD800-\uDBFF]$/u, '');
  while (JSON.stringify(bounded).length > 8_000)
    bounded = bounded.slice(0, Math.floor(bounded.length * 7_900 / JSON.stringify(bounded).length)).replace(/[\uD800-\uDBFF]$/u, '');
  return bounded;
}

// Called only by successful image interpretation and audio/video transcription.
// Asset row lock serializes publication and duplicate callback delivery.
export async function enqueueAssetTitle(tx: pg.PoolClient, scope: TaskScope, assetId: string, audioResourceId?: string) {
  const { rows: [source] } = await tx.query<{ title: string; revision: string; asset_revision: string; text: string }>(`
    SELECT a.title,a.content_asset_revision_id AS asset_revision,p.part_revision_id AS revision,p.content_markdown AS text
    FROM content_assets a JOIN users u ON u.id=a.user_id AND u.status='active' AND u.deleted_at IS NULL
    JOIN content_asset_parts p ON p.content_asset_id=a.content_asset_id AND p.part='raw'
    LEFT JOIN video_transcription_jobs v ON v.asset_id=a.content_asset_id AND v.audio_resource_id=$3
    LEFT JOIN task_inputs i ON i.id=v.task_id AND i.user_id=a.user_id AND i.workspace_id IS NULL
    WHERE a.content_asset_id=$1 AND a.user_id=$2 AND a.state='active' AND a.processing_status='ready'
      AND ((a.asset_kind='image' AND a.title='图片笔记') OR
        (a.asset_kind='audio' AND a.source_kind='home_upload' AND
          -- Direct video uploads carry the server's original default. Only mobile
          -- audio uploads (including locally extracted tracks) use App placeholders.
          CASE WHEN v.task_id IS NOT NULL THEN i.body::jsonb->>'defaultTitle'=a.title
            ELSE a.title ~ '^(recording|audio|video|album_video)_[0-9]{13}_[A-Za-z0-9]+$' END) OR
        (a.asset_kind='audio' AND a.source_kind='recorder_card' AND EXISTS (
          SELECT 1 FROM content_asset_resource_refs ref JOIN resources r ON r.resource_id=ref.resource_id
          WHERE ref.content_asset_id=a.content_asset_id AND ref.usage='original'
            AND r.user_id=a.user_id AND r.status='ready'
            -- The App may append an extension only to the upload. Match recordingSourceId's
            -- exact base64url key, removing PostgreSQL base64 padding and line breaks.
            AND (r.file_name=a.title OR split_part(a.source_id,'.',2)=
              translate(encode(convert_to(a.title,'UTF8'),'base64'),E'+/=\\n','-_')))))`, [assetId,scope.userId,audioResourceId]);
  if (!source) return;
  const text = titleSource(source.text);
  if (!text) return;
  const reference = `asset-title:${assetId}:${source.revision}`;
  if ((await tx.query('SELECT 1 FROM tasks WHERE user_id=$1 AND workspace_id IS NULL AND kind=$2 AND external_reference=$3',
    [scope.userId,titleGenerationKind,reference])).rowCount) return;
  const id = randomUUID();
  const input: TitleInput = {assetId,rawRevision:source.revision,assetRevision:source.asset_revision,title:source.title,text,
    sessionId:scope.sessionId,authMethod:scope.authMethod};
  await tx.query('INSERT INTO task_inputs(id,user_id,body) VALUES($1,$2,$3)', [id,scope.userId,JSON.stringify(input)]);
  await tx.query(`INSERT INTO tasks(id,user_id,kind,queue,state,trace_id,max_attempts,input_id,external_reference)
    VALUES($1,$2,$3,'generation','queued',$4,$5,$1,$6)`, [id,scope.userId,titleGenerationKind,scope.traceId,newTaskMaxAttempts(),reference]);
  await enqueueIntent(tx,id);
  await event(tx,id);
}

// Only a system auto-adopted outline may advance this fence. A user edit breaks
// the expected revision chain, so even renaming back cannot revive an old task.
// Caller holds the asset lock; do not acquire a task lock in the opposite order.
export async function advanceTitleAfterAutoOutline(tx: pg.PoolClient, userId: string, assetId: string,
  previousRevision: string, nextRevision: string) {
  await tx.query(`UPDATE task_inputs i SET body=jsonb_set(i.body::jsonb,'{assetRevision}',to_jsonb($4::text))::text
    FROM tasks t WHERE t.input_id=i.id AND t.id=i.id AND t.user_id=$1 AND i.user_id=$1
      AND t.kind=$5 AND t.state IN ('queued','running','retry_scheduled')
      AND CASE WHEN t.kind=$5 THEN i.body::jsonb->>'assetId' END=$2
      AND CASE WHEN t.kind=$5 THEN i.body::jsonb->>'assetRevision' END=$3`,
  [userId,assetId,previousRevision,nextRevision,titleGenerationKind]);
}
