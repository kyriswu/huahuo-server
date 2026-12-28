import type pg from 'pg';

/** The first login transaction also publishes the default assets to the normal account list.
 * Both the body and original file reference shared immutable content. */
export async function createDefaultContentAssets(tx: pg.PoolClient, userId: string) {
  await tx.query(`WITH templates AS MATERIALIZED (
    SELECT v.id AS version_id,v.title,v.asset_kind,v.content_sha256 AS body_sha256,v.source_url,v.file_id,f.oss_key,f.file_name,f.mime_type,coalesce(f.oss_size_bytes,f.size_bytes) AS size_bytes,
      coalesce(f.oss_sha256,f.content_sha256) AS content_sha256,
      gen_random_uuid() AS asset_id,gen_random_uuid() AS revision_id,gen_random_uuid() AS resource_id,
      row_number() OVER (ORDER BY t.created_at,t.id) AS position
    FROM default_content_assets t JOIN default_content_asset_versions v ON v.id=t.current_version_id AND v.default_content_asset_id=t.id
    LEFT JOIN default_content_asset_files f ON f.id=v.file_id WHERE v.enabled
  ), assets AS (
    INSERT INTO content_assets(content_asset_id,user_id,title,source_kind,source_id,content_asset_revision_id,etag,
      asset_kind,processing_status,initial_outline_pending,default_asset_unedited)
    SELECT asset_id,$1,title,'home_upload',source_url,revision_id,'"content-asset-'||asset_id||'-1"',asset_kind,'ready',false,true
    FROM templates RETURNING content_asset_id
  ), parts AS (
    INSERT INTO content_asset_parts(part_revision_id,content_asset_id,part,revision,content_markdown,content_sha256,shared_default_version_id)
    SELECT gen_random_uuid(),t.asset_id,p.part,1,'',p.body_hash,
      CASE WHEN p.part='raw' THEN t.version_id END
    FROM templates t JOIN assets a ON a.content_asset_id=t.asset_id
    CROSS JOIN LATERAL (VALUES ('raw',t.body_sha256::text),('outline',encode(sha256(''::bytea),'hex')),('germination',encode(sha256(''::bytea),'hex'))) p(part,body_hash)
  ), originals AS (
    INSERT INTO resources(resource_id,user_id,file_name,mime_type,size_bytes,sha256,object_key,object_version,storage_driver,
      status,reference_count,meta,default_asset_file_id)
    SELECT t.resource_id,$1,t.file_name,t.mime_type,t.size_bytes,t.content_sha256,t.resource_id,t.content_sha256,CASE WHEN t.oss_key IS NULL THEN 'postgres' ELSE 'shared-oss' END,
      'ready',1,'{"sourceKind":"home_upload"}'::jsonb,t.file_id FROM templates t JOIN assets a ON a.content_asset_id=t.asset_id
    WHERE t.file_id IS NOT NULL RETURNING resource_id
  ), asset_refs AS (
    INSERT INTO content_asset_resource_refs(content_asset_id,resource_id,ref_order,usage)
    SELECT t.asset_id,t.resource_id,0,'original' FROM templates t JOIN originals r ON r.resource_id=t.resource_id
  ), linked_resources AS (
    INSERT INTO resource_refs(resource_id,user_id,ref_kind,ref_id_external)
    SELECT t.resource_id,$1,'content_asset',t.asset_id::text FROM templates t JOIN originals r ON r.resource_id=t.resource_id
  ), cursor AS (
    INSERT INTO account_content_state(user_id,next_cursor)
    SELECT $1,count(*) FROM assets HAVING count(*)>0
    ON CONFLICT (user_id) DO UPDATE SET next_cursor=account_content_state.next_cursor+EXCLUDED.next_cursor,updated_at=now()
    RETURNING next_cursor
  )
  INSERT INTO content_events(event_id,user_id,cursor,operation_id,object_kind,object_id,change_type,tombstone,revision_id)
  SELECT gen_random_uuid(),$1,c.next_cursor-(SELECT count(*) FROM assets)+t.position,gen_random_uuid(),
    'content_asset',t.asset_id,'created',false,t.revision_id FROM templates t CROSS JOIN cursor c`, [userId]);
}
