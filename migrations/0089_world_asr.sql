-- System-owned transcriptions use the existing ASR task kind and receipt path.
-- Existing rows keep their original ownership and scheduling policy.
ALTER TABLE public.tasks DROP CONSTRAINT tasks_check;
ALTER TABLE public.tasks ADD CONSTRAINT tasks_check CHECK (
    (user_id IS NULL AND workspace_id IS NULL AND kind IN ('maintenance.check', 'processing.node-start')) OR
    (user_id IS NULL AND workspace_id IS NULL AND kind='content-asset.transcribe'
      AND queue='transcription' AND external_reference='funasr:'||id::text AND reservation_id IS NULL AND input_id IS NULL) OR
    (user_id IS NOT NULL AND CASE
      WHEN kind = 'content-asset.insight' THEN workspace_id IS NULL AND external_reference IS NOT NULL
      WHEN kind IN ('content-asset.tag-extract', 'kb.content-asset-index', 'kb.content-asset-cleanup',
                    'content-asset.transcribe', 'content-asset.recording-outline', 'content-asset.link-extract',
                    'content-asset.link-outline', 'content-asset.prepare-video-audio',
                    'content-asset.initial-outline', 'content-asset.extract-original', 'voiceprint.enroll',
                    'basic-positioning.analyze', 'chat.reply', 'chat.prepare-attachment', 'file-document.parse',
                    'chat.agent-reply', 'content-asset.generate-title')
        THEN workspace_id IS NULL
      WHEN kind = 'voiceprint.match-transcript' THEN workspace_id IS NULL AND queue = 'voiceprint' AND external_reference IS NOT NULL
      ELSE workspace_id IS NOT NULL OR kind = 'storage.delete'
    END)
);

ALTER TABLE public.funasr_jobs
  ADD COLUMN world_article_id bigint,
  DROP CONSTRAINT funasr_jobs_input_owner,
  ADD CONSTRAINT funasr_jobs_input_owner CHECK (
    (num_nonnulls(link_task_id,chat_media_kind,world_article_id)=0 AND asset_id IS NOT NULL AND raw_revision_id IS NOT NULL) OR
    (num_nonnulls(link_task_id,chat_media_kind,world_article_id)=1 AND asset_id IS NULL AND raw_revision_id IS NULL)
  );
CREATE INDEX funasr_jobs_world_waiting ON public.funasr_jobs(gpu_enqueued_at,task_id)
  WHERE world_article_id IS NOT NULL AND gpu_waiting_at IS NOT NULL AND finished_at IS NULL AND allocation_id IS NULL;
ALTER TABLE public.funasr_allocations ADD COLUMN world_only boolean NOT NULL DEFAULT false;

ALTER TABLE public.world_ingest_items
  ADD COLUMN asr_material jsonb CHECK (jsonb_typeof(asr_material)='object'),
  DROP CONSTRAINT world_ingest_items_next_action_check,
  ADD CONSTRAINT world_ingest_items_next_action_check CHECK (next_action IN (
    'fetch','waiting_asr','save','index','repair','reconcile','revoke','idle','blocked'
  ));
GRANT UPDATE (asr_material) ON public.world_ingest_items TO huahuo_worker;

-- Reserve object identity before PUT. The first ready timestamp survives all retries.
CREATE TABLE public.world_asr_parts (
  article_id bigint NOT NULL,
  ordinal integer NOT NULL CHECK (ordinal BETWEEN 0 AND 63),
  part_id text NOT NULL CHECK (btrim(part_id)<>''),
  object_id uuid NOT NULL UNIQUE,
  bucket text NOT NULL,
  object_version text,
  size_bytes bigint CHECK (size_bytes BETWEEN 45 AND 1073741824),
  ready_at timestamptz,
  task_id uuid UNIQUE,
  retries integer NOT NULL DEFAULT 0 CHECK (retries>=0),
  PRIMARY KEY (article_id,ordinal),
  UNIQUE (article_id,part_id),
  CHECK ((object_version IS NULL)=(ready_at IS NULL) AND (size_bytes IS NULL)=(ready_at IS NULL)),
  CHECK (task_id IS NULL OR ready_at IS NOT NULL)
);
REVOKE ALL ON public.world_asr_parts FROM PUBLIC,huahuo_api,huahuo_admin,huahuo_worker,huahuo_scheduler;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.world_asr_parts TO huahuo_worker;
GRANT SELECT (article_id,task_id) ON public.world_asr_parts TO huahuo_scheduler;
