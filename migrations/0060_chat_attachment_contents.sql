CREATE TABLE public.chat_attachment_contents (
  user_id uuid NOT NULL,
  resource_id uuid NOT NULL,
  task_id uuid NOT NULL UNIQUE,
  object_version text NOT NULL,
  content_text text,
  page_count integer CHECK (page_count > 0),
  PRIMARY KEY (user_id, resource_id)
);
GRANT SELECT, INSERT, UPDATE ON public.chat_attachment_contents TO huahuo_api;
GRANT SELECT, UPDATE, DELETE ON public.chat_attachment_contents TO huahuo_worker;
GRANT SELECT (ref_kind, created_at) ON public.resource_refs TO huahuo_scheduler;
CREATE INDEX resource_refs_expired_chat_drafts ON public.resource_refs(created_at)
  WHERE ref_kind='agent_chat_draft';

ALTER TABLE public.funasr_jobs
  DROP CONSTRAINT funasr_jobs_input_owner,
  ADD COLUMN chat_media_kind text CHECK (chat_media_kind IN ('audio', 'video')),
  ADD COLUMN chat_audio_identity text,
  ADD COLUMN chat_audio_version text,
  ADD COLUMN chat_audio_bytes bigint,
  ADD COLUMN chat_audio_ready_at timestamptz,
  ADD CONSTRAINT funasr_jobs_input_owner CHECK (
    (link_task_id IS NULL AND chat_media_kind IS NULL AND asset_id IS NOT NULL AND raw_revision_id IS NOT NULL) OR
    (num_nonnulls(link_task_id, chat_media_kind) = 1 AND asset_id IS NULL AND raw_revision_id IS NULL)
  );
CREATE INDEX funasr_jobs_chat_audio_cleanup ON public.funasr_jobs(task_id)
  WHERE chat_audio_identity IS NOT NULL;
ALTER TABLE public.tasks DROP CONSTRAINT tasks_check;
ALTER TABLE public.tasks ADD CONSTRAINT tasks_check CHECK (
    (user_id IS NULL AND workspace_id IS NULL AND kind IN ('maintenance.check', 'processing.node-start')) OR
    (user_id IS NOT NULL AND CASE
      WHEN kind = 'content-asset.insight' THEN workspace_id IS NULL AND external_reference IS NOT NULL
      WHEN kind IN ('content-asset.tag-extract', 'kb.content-asset-index', 'kb.content-asset-cleanup',
                    'content-asset.transcribe', 'content-asset.recording-outline', 'content-asset.link-extract',
                    'content-asset.link-outline', 'content-asset.prepare-video-audio',
                    'content-asset.initial-outline', 'content-asset.extract-original', 'voiceprint.enroll',
                    'basic-positioning.analyze', 'chat.reply', 'chat.prepare-attachment')
        THEN workspace_id IS NULL
      WHEN kind = 'voiceprint.match-transcript' THEN workspace_id IS NULL AND queue = 'voiceprint' AND external_reference IS NOT NULL
      ELSE workspace_id IS NOT NULL OR kind = 'storage.delete'
    END)
);
