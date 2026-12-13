ALTER TABLE public.funasr_jobs
    ADD COLUMN receipt_audio_ms bigint,
    ADD COLUMN receipt_processing_ms bigint,
    ADD COLUMN prior_upload_attempts integer NOT NULL DEFAULT 0;

ALTER TABLE public.funasr_allocations
    ADD COLUMN compute_device text CHECK (compute_device IN ('cpu', 'cuda:0')),
    ADD COLUMN pod_name text,
    ADD COLUMN pod_started_at timestamptz,
    ADD COLUMN container_started_at timestamptz,
    ADD COLUMN pod_ready_at timestamptz,
    ADD COLUMN pod_ended_at timestamptz,
    ADD COLUMN pod_end_reason text CHECK (pod_end_reason IN ('released', 'abnormal'));
CREATE INDEX funasr_allocations_pod_ready ON public.funasr_allocations (pod_ready_at DESC, id DESC)
    WHERE pod_ready_at IS NOT NULL;

CREATE TABLE public.asr_transcription_logs (
    task_id uuid PRIMARY KEY,
    user_id uuid NOT NULL,
    asset_id uuid,
    resource_id uuid NOT NULL,
    source_resource_id uuid,
    source_kind text NOT NULL CHECK (source_kind IN ('asset', 'video', 'link')),
    state text NOT NULL CHECK (state IN ('succeeded', 'failed', 'cancelled')),
    error_code text,
    trace_id text NOT NULL,
    created_at timestamptz NOT NULL,
    accepted_at timestamptz,
    finished_at timestamptz NOT NULL,
    audio_duration_ms bigint CHECK (audio_duration_ms >= 0),
    processing_ms bigint CHECK (processing_ms >= 0),
    elapsed_ms bigint NOT NULL CHECK (elapsed_ms >= 0),
    allocation_id uuid,
    compute_provider text,
    compute_device text,
    compute_qos text,
    upload_attempts integer NOT NULL CHECK (upload_attempts >= 0),
    recovered boolean NOT NULL,
    delivery text
);

CREATE INDEX asr_transcription_logs_finished
    ON public.asr_transcription_logs (finished_at DESC, task_id DESC);
CREATE INDEX asr_transcription_logs_user_finished
    ON public.asr_transcription_logs (user_id, finished_at DESC, task_id DESC);
CREATE INDEX asr_transcription_logs_resource_finished
    ON public.asr_transcription_logs (resource_id, finished_at DESC, task_id DESC);
CREATE INDEX asr_transcription_logs_source_finished
    ON public.asr_transcription_logs (source_resource_id, finished_at DESC, task_id DESC)
    WHERE source_resource_id IS NOT NULL;
CREATE INDEX asr_transcription_logs_allocation_delivered
    ON public.asr_transcription_logs (allocation_id) WHERE allocation_id IS NOT NULL AND delivery IS NOT NULL;

GRANT SELECT ON public.asr_transcription_logs TO huahuo_admin;
GRANT INSERT ON public.asr_transcription_logs TO huahuo_worker, huahuo_api, huahuo_scheduler;
GRANT SELECT (id, state, pod_name, compute_device, gpu_best_effort, pod_started_at, container_started_at,
    pod_ready_at, pod_ended_at, pod_end_reason)
    ON public.funasr_allocations TO huahuo_admin;
GRANT SELECT (id, provider, compute_device, gpu_best_effort)
    ON public.funasr_allocations TO huahuo_api, huahuo_scheduler;
GRANT SELECT (task_id, asset_id, resource_id, link_task_id, receipt_audio_ms,
    receipt_processing_ms, gpu_accepted_at, allocation_id, ack_pool_key, upload_attempts,
    prior_upload_attempts, gpu_recovered_at, delivery)
    ON public.funasr_jobs TO huahuo_scheduler;
