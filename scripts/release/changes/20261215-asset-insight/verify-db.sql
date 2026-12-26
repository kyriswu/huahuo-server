SELECT 'asset_insight_read_retry_permissions' AS check_name,
  has_column_privilege('huahuo_api', 'public.tasks', 'available_at', 'SELECT')
  AND has_column_privilege('huahuo_api', 'public.ai_template_runs', 'finished_at', 'SELECT')
  AND has_column_privilege('huahuo_api', 'public.content_asset_parts', 'content_markdown', 'SELECT')
  AND has_column_privilege('huahuo_worker', 'public.content_assets', 'initial_outline_pending', 'UPDATE') AS ok;
