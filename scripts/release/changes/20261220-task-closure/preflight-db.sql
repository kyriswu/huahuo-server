SELECT 'task_closure_0069_baseline' AS check_name,
  (SELECT max(version) FROM public.schema_migrations)=69
  AND to_regclass('public.task_outbox_open_order') IS NULL AS ok
UNION ALL
SELECT 'task_closure_live_leases_drained',
  NOT EXISTS (SELECT 1 FROM public.tasks
    WHERE state IN ('running','cancel_requested') AND lease_until>clock_timestamp())
  AND NOT EXISTS (SELECT 1 FROM public.asset_graph_accounts WHERE lease_until>clock_timestamp());
