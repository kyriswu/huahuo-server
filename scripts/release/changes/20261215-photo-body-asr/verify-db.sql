SELECT 'photo_body_and_transcript_index_access' AS check_name,
  bool_and(
    has_column_privilege(actor, 'public.content_asset_parts', 'content_markdown', 'UPDATE')
    AND has_column_privilege(actor, 'public.content_asset_resource_refs', 'usage', 'INSERT')
    AND has_table_privilege(actor, 'public.content_asset_resource_refs', 'DELETE')
    AND has_table_privilege(actor, 'public.kb_content_asset_hybrid_builds', 'SELECT')
    AND has_table_privilege(actor, 'public.kb_content_asset_hybrid_builds', 'INSERT')
    AND has_table_privilege(actor, 'public.kb_content_asset_hybrid_builds', 'UPDATE')
    AND has_column_privilege(actor, 'public.tasks', 'kind', 'INSERT')
    AND has_column_privilege(actor, 'public.task_inputs', 'body', 'INSERT')
    AND has_column_privilege(actor, 'public.task_outbox', 'task_id', 'INSERT')
  ) AS ok
FROM (VALUES ('huahuo_api'), ('huahuo_worker')) AS roles(actor);
