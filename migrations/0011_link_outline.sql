ALTER TABLE public.tasks DROP CONSTRAINT tasks_check;
ALTER TABLE public.tasks ADD CONSTRAINT tasks_check CHECK (
  (user_id IS NULL AND workspace_id IS NULL AND kind IN ('maintenance.check', 'processing.node-start')) OR
  (user_id IS NOT NULL AND CASE
    WHEN kind IN ('content-asset.tag-extract', 'kb.content-asset-index', 'kb.content-asset-cleanup',
                  'content-asset.transcribe', 'content-asset.recording-outline', 'content-asset.link-extract',
                  'content-asset.link-outline')
      THEN workspace_id IS NULL
    ELSE workspace_id IS NOT NULL OR kind = 'storage.delete'
  END)
);

ALTER TABLE public.content_jobs ADD COLUMN outline_task_id uuid,
  ADD CONSTRAINT content_jobs_outline_import CHECK (outline_task_id IS NULL OR operation = 'import');
CREATE UNIQUE INDEX content_jobs_outline_task ON public.content_jobs (outline_task_id)
  WHERE outline_task_id IS NOT NULL;
