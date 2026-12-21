SELECT 'document_physical_binding_columns' AS check_name,
  (SELECT count(*) = 2 FROM pg_attribute
   WHERE attrelid = 'public.funasr_ack_node_pools'::regclass AND attnotnull AND NOT attisdropped
     AND ((attname = 'document_ready_bindings' AND atttypid = 'jsonb'::regtype)
       OR (attname = 'document_removal_instances' AND atttypid = 'jsonb'::regtype))) AS ok
UNION ALL
SELECT 'document_physical_binding_permissions',
  has_column_privilege('huahuo_worker', 'public.funasr_ack_node_pools', 'document_ready_bindings', 'UPDATE')
  AND has_column_privilege('huahuo_worker', 'public.funasr_ack_node_pools', 'document_removal_instances', 'UPDATE')
  AND has_column_privilege('huahuo_admin', 'public.funasr_ack_node_pools', 'document_ready_bindings', 'SELECT')
  AND has_column_privilege('huahuo_admin', 'public.funasr_ack_node_pools', 'document_removal_instances', 'SELECT')
  AND NOT has_column_privilege('huahuo_admin', 'public.funasr_ack_node_pools', 'document_removal_instances', 'UPDATE')
UNION ALL
SELECT 'document_recent_settlement_index',
  EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('public.processing_node_assignments_ack_settled_at')
    AND indisvalid AND indisready);
