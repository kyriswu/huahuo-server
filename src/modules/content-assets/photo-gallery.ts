import type pg from 'pg';
import { kbImages } from '../../lib/kb-images.js';
import type { ContentAssetResourceRef } from './content-asset-images.js';

// Shared with the asset list. Only resolve live, owned links. Historical import
// inputs tell us the original order, but never grant access to an unlinked file.
export const photoGallerySql = `
  WITH photos AS MATERIALIZED (
    SELECT ref.resource_id,ref.ref_order,ref.usage,ref.alt
    FROM content_asset_resource_refs ref JOIN resources r ON r.resource_id=ref.resource_id
    WHERE ref.content_asset_id=page.content_asset_id AND r.user_id=page.user_id
      AND r.status='ready' AND r.mime_type ILIKE 'image/%'
      AND ((ref.usage='original' AND (ref.anchor IS NULL OR ref.anchor='raw'))
        OR (ref.usage='inline-image' AND ref.anchor='raw'))
  ), legacy AS (
    SELECT CASE WHEN i.body IS JSON OBJECT THEN i.body::jsonb END AS input
    FROM content_jobs c JOIN tasks t ON t.id=c.task_id AND t.user_id=page.user_id AND t.workspace_id IS NULL
    LEFT JOIN task_inputs i ON i.id=t.input_id AND i.user_id=t.user_id
    WHERE c.content_asset_id=page.content_asset_id AND c.operation='import'
      AND c.provider IN ('image-ocr','image-interpretation')
      AND NOT EXISTS (SELECT 1 FROM photos WHERE usage='original')
    ORDER BY t.created_at,t.id LIMIT 1
  ), imported AS (
    SELECT id,ord FROM legacy CROSS JOIN LATERAL jsonb_array_elements_text(
      CASE WHEN jsonb_typeof(input->'resourceIds')='array' THEN input->'resourceIds'
           WHEN input->>'resourceId' IS NOT NULL THEN jsonb_build_array(input->>'resourceId')
           ELSE '[]'::jsonb END) WITH ORDINALITY AS items(id,ord)
  )
  SELECT p.resource_id, p.alt, p.usage, coalesce(i.ord,p.ref_order) AS position
  FROM photos p LEFT JOIN imported i ON i.id=p.resource_id::text
  WHERE p.usage='original' OR (
    NOT EXISTS (SELECT 1 FROM photos WHERE usage='original')
    AND (i.id IS NOT NULL OR (NOT EXISTS (SELECT 1 FROM imported)
      AND (EXISTS (SELECT 1 FROM legacy) OR EXISTS (
        SELECT 1 FROM content_asset_parts WHERE content_asset_id=page.content_asset_id AND part='raw' AND revision=1)))))
`;

export async function readPhotoGallery(tx: pg.PoolClient, userId: string, id: string) {
  const {rows} = await tx.query<{resourceId:string; alt:string|null; legacy:boolean}>(`
    SELECT g.resource_id AS "resourceId",g.alt,g.usage='inline-image' AS legacy
    FROM content_assets page CROSS JOIN LATERAL (${photoGallerySql}) g
    WHERE page.content_asset_id=$1 AND page.user_id=$2 AND page.asset_kind='image'
    ORDER BY g.position`, [id,userId]);
  const ids = new Set<string>();
  const originals: ContentAssetResourceRef[] = [];
  for (const {resourceId,alt} of rows) {
    if (ids.has(resourceId)) continue;
    ids.add(resourceId);
    originals.push({resourceId,alt,usage:'original'});
  }
  return {originals, ids, legacy:rows[0]?.legacy ?? false};
}

// Old notes interleaved each photo and its interpretation. Strip only the
// gallery nodes, leaving code samples and later inline uploads untouched.
export function withoutOriginals(raw: string, ids: Set<string>) {
  const pieces: string[] = [];
  let start=0;
  for (const image of kbImages(raw)) {
    if (!ids.has(image.resourceId)) continue;
    pieces.push(raw.slice(start,image.nodeStart));
    start=image.nodeEnd;
    if (raw.startsWith('\n\n',start)) start+=2;
  }
  return pieces.join('')+raw.slice(start);
}
