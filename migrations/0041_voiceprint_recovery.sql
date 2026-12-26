ALTER TABLE public.voiceprint_dispatch
  ADD COLUMN inflight_limit integer NOT NULL DEFAULT 2 CHECK (inflight_limit BETWEEN 1 AND 32),
  ADD COLUMN probe_after timestamptz NOT NULL DEFAULT (now()+interval '15 seconds'),
  ADD COLUMN resume_after timestamptz NOT NULL DEFAULT now();

CREATE INDEX tasks_voiceprint_active ON public.tasks (lease_until)
  WHERE state='running' AND kind IN ('voiceprint.enroll','voiceprint.match-transcript');

ALTER TABLE public.tasks
  ADD COLUMN voiceprint_failure_since timestamptz,
  ADD COLUMN voiceprint_failures integer NOT NULL DEFAULT 0;

ALTER TABLE public.funasr_jobs
  ADD COLUMN voiceprint_clips jsonb,
  ADD COLUMN voiceprint_retry_offsets integer[] NOT NULL DEFAULT '{}';

-- Release verification checks the existence of the singleton using each runtime role.
GRANT SELECT (id) ON public.voiceprint_dispatch TO huahuo_api, huahuo_scheduler, huahuo_admin;
