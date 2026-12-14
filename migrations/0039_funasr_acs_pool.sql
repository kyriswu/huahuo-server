-- Preserve old submissions and allocations during the Worker rollout.
ALTER TABLE public.funasr_allocations
  ADD COLUMN gpu_url text,
  ADD COLUMN gpu_slots integer,
  ADD COLUMN gpu_expires_at timestamptz,
  ADD COLUMN gpu_ready_at timestamptz,
  ADD COLUMN gpu_best_effort boolean,
  ADD COLUMN gpu_idle_since timestamptz,
  ADD COLUMN gpu_retry_at timestamptz;

DROP INDEX public.funasr_allocations_active;
CREATE UNIQUE INDEX funasr_allocations_active ON public.funasr_allocations (provider)
  WHERE provider = 'fixed' AND state = 'active';
CREATE INDEX funasr_allocations_acs_live ON public.funasr_allocations (created_at)
  WHERE provider = 'acs' AND state <> 'released';

ALTER TABLE public.funasr_jobs
  ADD COLUMN gpu_enqueued_at timestamptz,
  ADD COLUMN gpu_waiting_at timestamptz,
  ADD COLUMN gpu_audio_seconds double precision,
  ADD COLUMN gpu_accepted_at timestamptz;

CREATE INDEX funasr_jobs_gpu_waiting ON public.funasr_jobs (gpu_enqueued_at, task_id)
  WHERE gpu_waiting_at IS NOT NULL AND allocation_id IS NULL AND finished_at IS NULL AND ack_pool_key IS NULL;

CREATE INDEX funasr_jobs_gpu_short_waiting ON public.funasr_jobs (gpu_enqueued_at, task_id)
  WHERE gpu_waiting_at IS NOT NULL AND allocation_id IS NULL AND finished_at IS NULL AND ack_pool_key IS NULL
    AND gpu_audio_seconds <= 600;

CREATE INDEX funasr_allocations_gpu_retry ON public.funasr_allocations (gpu_retry_at DESC)
  WHERE gpu_retry_at IS NOT NULL;
