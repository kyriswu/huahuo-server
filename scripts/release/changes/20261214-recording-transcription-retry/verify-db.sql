SELECT 'recording_retry_reads_task_and_original_audio' AS check_name,
  has_column_privilege('huahuo_api', 'public.tasks', 'external_state', 'SELECT')
  AND has_table_privilege('huahuo_api', 'public.content_asset_resource_refs', 'SELECT')
  AND has_table_privilege('huahuo_api', 'public.resources', 'SELECT') AS ok
UNION ALL
SELECT 'scheduler_outbox_observation_access',
  has_column_privilege('huahuo_scheduler', 'public.task_outbox', 'status', 'SELECT')
  AND has_column_privilege('huahuo_scheduler', 'public.task_outbox', 'created_at', 'SELECT')
  AND has_column_privilege('huahuo_scheduler', 'public.task_outbox', 'available_at', 'SELECT')
  AND has_column_privilege('huahuo_scheduler', 'public.task_outbox', 'lease_until', 'SELECT') AS ok;
