SELECT 'document_queue_reference_readable' AS check_name,
  has_column_privilege(current_user, 'public.tasks', 'external_reference', 'SELECT') AS ok
UNION ALL
SELECT 'document_assignment_snapshot_readable',
  has_column_privilege(current_user, 'public.processing_node_assignments', 'snapshot', 'SELECT');
