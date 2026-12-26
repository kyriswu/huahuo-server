-- The test cutover stops document admissions and settles old endpoint assignments before migration.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.tasks
    WHERE pending_document_node_id IS NOT NULL
      AND state NOT IN ('succeeded', 'failed', 'cancelled')
  ) OR EXISTS (
    SELECT 1 FROM public.processing_node_assignments
    WHERE capability = 'document' AND NOT settled AND snapshot ? 'ackPool'
  ) THEN
    RAISE EXCEPTION 'DOCUMENT_ACK_CUTOVER_REQUIRES_DRAIN';
  END IF;
END
$$;

ALTER TABLE public.funasr_ack_node_pools
  DROP CONSTRAINT funasr_ack_node_pools_desired_operation_check,
  ADD CONSTRAINT funasr_ack_node_pools_desired_operation_check CHECK (desired_operation IN (0, 1, 2)),
  DROP COLUMN document_ready_at,
  DROP COLUMN document_max_concurrency,
  DROP COLUMN document_startup_timed_out,
  ADD COLUMN document_ready_endpoints uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN document_observed_at timestamptz,
  ADD CONSTRAINT document_ack_endpoint_observation CHECK (
    cardinality(document_ready_endpoints) <= 2
    AND (cardinality(document_ready_endpoints) = 0) = (document_observed_at IS NULL)
  );

GRANT SELECT (ready_at, max_concurrency, startup_timed_out, document_ready_endpoints, document_observed_at)
  ON TABLE public.funasr_ack_node_pools TO huahuo_admin;
