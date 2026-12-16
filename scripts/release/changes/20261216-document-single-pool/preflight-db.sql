SELECT 'document_ack_cutover_drained' AS check_name,
  NOT EXISTS (
    SELECT 1 FROM public.tasks
    WHERE pending_document_node_id IS NOT NULL AND state NOT IN ('succeeded', 'failed', 'cancelled')
  )
  AND NOT EXISTS (
    SELECT 1 FROM public.processing_node_assignments
    WHERE capability = 'document' AND NOT settled AND snapshot ? 'ackPool'
  ) AS ok;
