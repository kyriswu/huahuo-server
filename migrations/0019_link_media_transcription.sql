-- Resolved text/ordering is durable. Expiring platform video URLs are never persisted.
CREATE TABLE public.link_media_imports (
    link_task_id uuid PRIMARY KEY,
    platform text NOT NULL,
    title text NOT NULL,
    nodes jsonb NOT NULL CHECK (jsonb_typeof(nodes) = 'array')
);

CREATE TABLE public.link_media_parts (
    link_task_id uuid NOT NULL,
    node_index integer NOT NULL CHECK (node_index >= 0),
    resource_id uuid NOT NULL UNIQUE,
    asr_task_id uuid UNIQUE,
    output_identity text NOT NULL,
    output_bucket text NOT NULL,
    output_version text,
    output_bytes bigint,
    cleanup_after timestamptz,
    PRIMARY KEY (link_task_id, node_index),
    CHECK ((output_version IS NULL) = (output_bytes IS NULL)),
    CHECK (output_bytes BETWEEN 44 AND 1073741824)
);
CREATE INDEX link_media_parts_cleanup ON public.link_media_parts (cleanup_after,resource_id)
    WHERE cleanup_after IS NOT NULL;

ALTER TABLE public.funasr_jobs
    ADD COLUMN link_task_id uuid,
    ALTER COLUMN asset_id DROP NOT NULL,
    ALTER COLUMN raw_revision_id DROP NOT NULL,
    ADD CONSTRAINT funasr_jobs_input_owner CHECK (
        (link_task_id IS NULL AND asset_id IS NOT NULL AND raw_revision_id IS NOT NULL) OR
        (link_task_id IS NOT NULL AND asset_id IS NULL AND raw_revision_id IS NULL)
    ),
    -- Older callback handlers cannot apply a link result to an audio asset. Reject their
    -- empty success receipt so the current Worker can still retrieve the original result.
    ADD CONSTRAINT funasr_link_receipt_has_outcome CHECK (
        link_task_id IS NULL OR event_id IS NULL OR transcript IS NOT NULL OR error_code IS NOT NULL
    );
CREATE UNIQUE INDEX funasr_jobs_link_input ON public.funasr_jobs (link_task_id,resource_id)
    WHERE link_task_id IS NOT NULL;

GRANT SELECT, INSERT ON public.link_media_imports TO huahuo_worker;
GRANT SELECT, INSERT, UPDATE ON public.link_media_parts TO huahuo_worker;
GRANT SELECT ON public.link_media_parts TO huahuo_api, huahuo_scheduler;
