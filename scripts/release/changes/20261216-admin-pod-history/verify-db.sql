SELECT 'admin_workload_pod_history_storage' AS check_name,
  EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid=to_regclass('public.admin_workload_pod_history')
    AND contype='p' AND pg_get_constraintdef(oid)='PRIMARY KEY (workload, pod_uid)')
  AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('public.admin_workload_pod_history_recent')
    AND indisvalid AND indisready) AS ok
UNION ALL
SELECT 'admin_workload_pod_history_permissions',
  NOT EXISTS (SELECT 1 FROM (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE')) AS grants(action)
    WHERE NOT has_table_privilege('huahuo_admin', 'public.admin_workload_pod_history', grants.action))
  AND has_column_privilege('huahuo_admin', 'public.funasr_allocations', 'provider', 'SELECT');
