-- A row identifies one physical pool and already contains its resize intent,
-- clock and FunASR probe. Docling has its own probe on that same pool.
-- Probe state starts unknown until the next observation. No backfill is needed.
ALTER TABLE public.funasr_ack_node_pools
  ADD COLUMN document_ready_at timestamptz,
  ADD COLUMN document_startup_timed_out boolean NOT NULL DEFAULT false,
  ADD COLUMN document_max_concurrency integer CHECK (document_max_concurrency > 0),
  ADD CONSTRAINT document_ack_readiness_pair CHECK (
    (document_ready_at IS NULL) = (document_max_concurrency IS NULL)
  );

-- Admin document trials may read their gate and cancel the common idle window.
-- Only the Worker can publish capacity or change the physical pool lifecycle.
GRANT SELECT (pool_key, idle_since, started_at, document_ready_at, document_max_concurrency,
              document_startup_timed_out, desired_operation, operation_at, operation_accepted),
      UPDATE (idle_since)
  ON TABLE public.funasr_ack_node_pools TO huahuo_admin;

-- Capture workload demand when an API transaction persists a parser task. Binding a
-- processing-node assignment clears this field in the same transaction.
ALTER TABLE public.tasks ADD COLUMN pending_document_node_id uuid;
CREATE INDEX tasks_pending_document_node ON public.tasks (pending_document_node_id)
  WHERE pending_document_node_id IS NOT NULL AND cancel_requested_at IS NULL
    AND state NOT IN ('succeeded', 'failed', 'cancelled', 'cancel_requested');
