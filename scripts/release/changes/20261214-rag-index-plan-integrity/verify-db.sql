SELECT 'recording_retry_reads_task_and_original_audio' AS check_name,
  has_column_privilege('huahuo_api', 'public.tasks', 'external_state', 'SELECT')
  AND has_table_privilege('huahuo_api', 'public.content_asset_resource_refs', 'SELECT')
  AND has_table_privilege('huahuo_api', 'public.resources', 'SELECT') AS ok
UNION ALL
SELECT 'scheduler_outbox_observation_access',
  has_column_privilege('huahuo_scheduler', 'public.task_outbox', 'status', 'SELECT')
  AND has_column_privilege('huahuo_scheduler', 'public.task_outbox', 'created_at', 'SELECT')
  AND has_column_privilege('huahuo_scheduler', 'public.task_outbox', 'available_at', 'SELECT')
  AND has_column_privilege('huahuo_scheduler', 'public.task_outbox', 'lease_until', 'SELECT')
UNION ALL
SELECT 'kb_empty_plan_reason_column',
  EXISTS (SELECT 1 FROM pg_attribute
    WHERE attrelid='public.kb_content_asset_hybrid_builds'::regclass AND attname='empty_plan_reason'
      AND atttypid='text'::regtype AND NOT attnotnull AND NOT attisdropped)
  AND has_column_privilege('huahuo_worker', 'public.kb_content_asset_hybrid_builds', 'empty_plan_reason', 'UPDATE')
  AND has_column_privilege('huahuo_api', 'public.kb_content_asset_hybrid_builds', 'empty_plan_reason', 'UPDATE');
