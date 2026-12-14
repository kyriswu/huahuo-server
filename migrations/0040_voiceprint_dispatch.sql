ALTER TABLE public.tasks DROP CONSTRAINT tasks_queue_check;
ALTER TABLE public.tasks ADD CONSTRAINT tasks_queue_check
  CHECK (queue IN ('content', 'ai', 'commercial', 'maintenance', 'voiceprint'));

ALTER TABLE public.tasks DROP CONSTRAINT tasks_check;
ALTER TABLE public.tasks ADD CONSTRAINT tasks_check CHECK (
    (user_id IS NULL AND workspace_id IS NULL AND kind IN ('maintenance.check', 'processing.node-start')) OR
    (user_id IS NOT NULL AND CASE
      WHEN kind = 'content-asset.insight' THEN workspace_id IS NULL AND external_reference IS NOT NULL
      WHEN kind IN ('content-asset.tag-extract', 'kb.content-asset-index', 'kb.content-asset-cleanup',
                    'content-asset.transcribe', 'content-asset.recording-outline', 'content-asset.link-extract',
                    'content-asset.link-outline', 'content-asset.prepare-video-audio',
                    'content-asset.initial-outline', 'content-asset.extract-original', 'voiceprint.enroll',
                    'basic-positioning.analyze', 'chat.reply')
        THEN workspace_id IS NULL
      WHEN kind = 'voiceprint.match-transcript' THEN workspace_id IS NULL AND queue = 'voiceprint' AND external_reference IS NOT NULL
      ELSE workspace_id IS NOT NULL OR kind = 'storage.delete'
    END)
);

CREATE TABLE public.voiceprint_dispatch (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),
  enrollments_since_match integer NOT NULL DEFAULT 0 CHECK (enrollments_since_match BETWEEN 0 AND 32)
);
INSERT INTO public.voiceprint_dispatch DEFAULT VALUES;
GRANT SELECT, UPDATE ON public.voiceprint_dispatch TO huahuo_worker;

CREATE INDEX tasks_voiceprint_ready
  ON public.tasks (kind, available_at, created_at, id)
  WHERE kind IN ('voiceprint.enroll', 'voiceprint.match-transcript')
    AND (state IN ('queued', 'retry_scheduled') OR (kind = 'voiceprint.match-transcript' AND state = 'waiting_external'))
    AND external_state = 'none';

CREATE UNIQUE INDEX tasks_voiceprint_match_source
  ON public.tasks (external_reference) WHERE kind = 'voiceprint.match-transcript';

ALTER TABLE public.funasr_jobs ADD COLUMN voiceprint_match_offset integer NOT NULL DEFAULT 0;
