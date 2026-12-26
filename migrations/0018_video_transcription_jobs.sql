-- Each accepted video extraction owns a stable source version and an exclusive WAV key.
CREATE TABLE public.video_transcription_jobs (
    task_id uuid PRIMARY KEY,
    asset_id uuid NOT NULL,
    source_resource_id uuid NOT NULL,
    source_version text NOT NULL CHECK (source_version <> ''),
    raw_revision_id uuid NOT NULL,
    audio_resource_id uuid NOT NULL UNIQUE,
    asr_credits integer NOT NULL DEFAULT 0 CHECK (asr_credits >= 0),
    output_identity text,
    output_bucket text,
    output_version text,
    cleanup_after timestamptz
);
CREATE INDEX video_transcription_jobs_asset ON public.video_transcription_jobs (asset_id, raw_revision_id);
CREATE INDEX video_transcription_jobs_cleanup ON public.video_transcription_jobs (cleanup_after)
    WHERE cleanup_after IS NOT NULL;

ALTER TABLE public.tasks DROP CONSTRAINT tasks_check;
ALTER TABLE public.tasks ADD CONSTRAINT tasks_check CHECK (
    (user_id IS NULL AND workspace_id IS NULL AND kind IN ('maintenance.check', 'processing.node-start')) OR
    (user_id IS NOT NULL AND CASE
      WHEN kind = 'content-asset.insight' THEN workspace_id IS NULL AND external_reference IS NOT NULL
      WHEN kind IN ('content-asset.tag-extract', 'kb.content-asset-index', 'kb.content-asset-cleanup',
                    'content-asset.transcribe', 'content-asset.recording-outline', 'content-asset.link-extract',
                    'content-asset.link-outline', 'content-asset.prepare-video-audio')
        THEN workspace_id IS NULL
      ELSE workspace_id IS NOT NULL OR kind = 'storage.delete'
    END)
);

GRANT SELECT, INSERT ON public.video_transcription_jobs TO huahuo_api;
GRANT SELECT, UPDATE (cleanup_after) ON public.video_transcription_jobs TO huahuo_worker, huahuo_scheduler;
GRANT UPDATE (cleanup_after) ON public.video_transcription_jobs TO huahuo_api;
GRANT INSERT ON public.resources, public.resource_refs TO huahuo_worker;

GRANT UPDATE (output_identity, output_bucket, output_version) ON public.video_transcription_jobs TO huahuo_worker;
GRANT UPDATE (processing_status, content_asset_revision, content_asset_revision_id, etag, updated_at)
    ON public.content_assets TO huahuo_scheduler;
GRANT INSERT (user_id), UPDATE (next_cursor, updated_at) ON public.account_content_state TO huahuo_scheduler;
GRANT INSERT ON public.content_events TO huahuo_scheduler;
