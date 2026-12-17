SELECT 'ack_node_limit_five' AS check_name, EXISTS (
  SELECT 1
  FROM pg_constraint
  WHERE conrelid='public.funasr_ack_node_pools'::regclass
    AND conname='funasr_ack_node_pools_desired_operation_check'
    AND convalidated
    AND pg_get_constraintdef(oid) LIKE '%desired_operation >= 0%'
    AND pg_get_constraintdef(oid) LIKE '%desired_operation <= 5%'
) AS ok
UNION ALL
SELECT 'document_readiness_five_endpoints', EXISTS (
  SELECT 1
  FROM pg_constraint
  WHERE conrelid='public.funasr_ack_node_pools'::regclass
    AND conname='document_ack_endpoint_observation'
    AND convalidated
    AND pg_get_constraintdef(oid) LIKE '%cardinality(document_ready_endpoints) <= 5%'
)
UNION ALL
SELECT 'document_pool_worker_admin_access',
  has_column_privilege('huahuo_worker','public.funasr_ack_node_pools','document_ready_endpoints','UPDATE')
  AND has_column_privilege('huahuo_worker','public.funasr_ack_node_pools','desired_operation','UPDATE')
  AND has_column_privilege('huahuo_admin','public.funasr_ack_node_pools','document_ready_endpoints','SELECT')
  AND NOT has_column_privilege('huahuo_admin','public.funasr_ack_node_pools','desired_operation','UPDATE')
UNION ALL
SELECT 'no_physical_foreign_keys', NOT EXISTS (
  SELECT 1 FROM pg_constraint WHERE connamespace='public'::regnamespace AND contype='f'
);
