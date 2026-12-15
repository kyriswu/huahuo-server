SELECT 'parser_stop_worker_assignment' AS check_name,
  has_column_privilege('huahuo_worker', 'public.processing_node_assignments', 'settled', 'UPDATE')
  AND has_column_privilege('huahuo_worker', 'public.tasks', 'external_reference', 'UPDATE') AS ok
UNION ALL
SELECT 'parser_stop_callback_receipt',
  has_column_privilege('huahuo_worker', 'public.document_parse_callbacks', 'deadline_at', 'SELECT')
  AND has_column_privilege('huahuo_worker', 'public.document_parse_callbacks', 'consumed', 'UPDATE')
  AND has_column_privilege('huahuo_api', 'public.document_parse_callbacks', 'result', 'UPDATE');
