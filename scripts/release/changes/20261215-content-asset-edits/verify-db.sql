SELECT 'content_asset_edit_permissions' AS check_name,
  has_column_privilege('huahuo_api', 'public.content_asset_audio_transcripts', 'transcript', 'UPDATE')
  AND has_column_privilege('huahuo_api', 'public.content_asset_parts', 'content_markdown', 'UPDATE')
  AND has_column_privilege('huahuo_api', 'public.task_inputs', 'body', 'SELECT')
  AND has_column_privilege('huahuo_worker', 'public.task_inputs', 'body', 'SELECT')
  AND has_column_privilege('huahuo_worker', 'public.content_asset_resource_refs', 'usage', 'INSERT')
  AND has_column_privilege('huahuo_worker', 'public.content_asset_parts', 'part_revision_id', 'UPDATE') AS ok;
