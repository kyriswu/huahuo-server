SELECT 'document_parser_assignment_access' AS check_name,
  has_column_privilege('huahuo_worker', 'public.processing_node_assignments', 'started', 'UPDATE')
  AND has_column_privilege('huahuo_worker', 'public.processing_node_assignments', 'settled', 'UPDATE')
  AND has_column_privilege('huahuo_api', 'public.processing_node_assignments', 'settled', 'UPDATE') AS ok
UNION ALL
SELECT 'document_parser_callback_access',
  has_column_privilege('huahuo_scheduler', 'public.document_parse_callbacks', 'deadline_at', 'SELECT')
  AND has_column_privilege('huahuo_api', 'public.document_parse_callbacks', 'consumed', 'UPDATE');
