WITH columns(relation_name, column_name, column_type) AS (
  VALUES ('content_assets', 'initial_outline_pending', 'boolean'),
    ('content_asset_parts', 'part_revision_id', 'uuid'),
    ('content_asset_parts', 'content_markdown', 'text'),
    ('content_asset_resource_refs', 'resource_id', 'uuid'),
    ('resources', 'file_name', 'text'),
    ('chat_attachment_contents', 'content_text', 'text'),
    ('kb_content_asset_hybrid_builds', 'source_revision', 'text'),
    ('kb_content_asset_hybrid_chunks', 'source_end', 'integer')
)
SELECT 'document_and_attachment_fields' AS check_name, NOT EXISTS (
  SELECT 1 FROM columns c WHERE NOT EXISTS (
    SELECT 1 FROM pg_attribute a
    WHERE a.attrelid = to_regclass('public.' || c.relation_name)
      AND a.attname = c.column_name AND a.atttypid = to_regtype(c.column_type)
      AND a.attnum > 0 AND NOT a.attisdropped
  )
) AS ok
UNION ALL
SELECT 'asset_index_permissions',
  has_table_privilege('huahuo_api', 'public.content_asset_parts', 'SELECT')
  AND has_table_privilege('huahuo_api', 'public.kb_content_asset_hybrid_builds', 'INSERT')
  AND has_table_privilege('huahuo_worker', 'public.kb_content_asset_hybrid_builds', 'UPDATE')
  AND has_table_privilege('huahuo_worker', 'public.kb_content_asset_hybrid_chunks', 'INSERT')
  AND has_table_privilege('huahuo_worker', 'public.chat_attachment_contents', 'UPDATE');
