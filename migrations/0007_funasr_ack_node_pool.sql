-- Persist CPU pool coordination and bind each in-flight submission to its pool.
-- Existing FunASR jobs keep their current compute path. The new columns are nullable.
CREATE TABLE public.funasr_ack_node_pools (
  pool_key text PRIMARY KEY,
  idle_since timestamptz,
  started_at timestamptz,
  ready_at timestamptz,
  startup_timed_out boolean NOT NULL DEFAULT false,
  desired_operation smallint CHECK (desired_operation IN (0, 1)),
  operation_at timestamptz,
  operation_accepted boolean NOT NULL DEFAULT false,
  CHECK ((desired_operation IS NULL) = (operation_at IS NULL)),
  CHECK (desired_operation IS NOT NULL OR NOT operation_accepted)
);
GRANT SELECT, INSERT, UPDATE ON TABLE public.funasr_ack_node_pools TO huahuo_worker;

ALTER TABLE public.funasr_jobs ADD COLUMN ack_pool_key text;
CREATE INDEX funasr_jobs_ack_pool_unfinished ON public.funasr_jobs (ack_pool_key) WHERE finished_at IS NULL;
