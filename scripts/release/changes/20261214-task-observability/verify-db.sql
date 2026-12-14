SELECT 'scheduler_outbox_observation_access' AS check_name,
  has_column_privilege('huahuo_scheduler', 'public.task_outbox', 'status', 'SELECT')
  AND has_column_privilege('huahuo_scheduler', 'public.task_outbox', 'created_at', 'SELECT')
  AND has_column_privilege('huahuo_scheduler', 'public.task_outbox', 'available_at', 'SELECT')
  AND has_column_privilege('huahuo_scheduler', 'public.task_outbox', 'lease_until', 'SELECT') AS ok;
