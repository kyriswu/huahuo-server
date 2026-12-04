SELECT 'shared_ack_readiness' AS check_name, EXISTS (
  SELECT 1 FROM pg_constraint WHERE conrelid='public.funasr_ack_node_pools'::regclass
    AND conname='document_ack_readiness_pair' AND convalidated
) AND has_column_privilege('huahuo_worker','public.funasr_ack_node_pools','document_max_concurrency','UPDATE')
  AND has_column_privilege('huahuo_worker','public.funasr_ack_node_pools','document_startup_timed_out','UPDATE') AS ok
UNION ALL
SELECT 'shared_ack_admin_admission',
  has_column_privilege('huahuo_admin','public.funasr_ack_node_pools','document_ready_at','SELECT')
  AND has_column_privilege('huahuo_admin','public.funasr_ack_node_pools','document_max_concurrency','SELECT')
  AND has_column_privilege('huahuo_admin','public.funasr_ack_node_pools','idle_since','UPDATE')
  AND NOT has_column_privilege('huahuo_admin','public.funasr_ack_node_pools','desired_operation','UPDATE')
  AND NOT has_column_privilege('huahuo_admin','public.funasr_ack_node_pools','max_concurrency','UPDATE')
UNION ALL
SELECT 'document_queue_lookup', EXISTS (
  SELECT 1 FROM pg_index WHERE indrelid='public.tasks'::regclass
    AND indexrelid=to_regclass('public.tasks_pending_document_node') AND indisvalid AND indisready
    AND indpred IS NOT NULL
)
UNION ALL
SELECT 'no_physical_foreign_keys', NOT EXISTS (
  SELECT 1 FROM pg_constraint WHERE connamespace='public'::regnamespace AND contype='f'
);
