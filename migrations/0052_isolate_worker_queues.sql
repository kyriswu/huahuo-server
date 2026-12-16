ALTER TABLE public.tasks
  DROP CONSTRAINT tasks_queue_check,
  ADD CONSTRAINT tasks_queue_check
    CHECK (queue IN ('indexing', 'transcription', 'extraction', 'generation', 'maintenance', 'voiceprint'));

UPDATE public.runtime_configuration
SET "values" = "values" - ARRAY['tasks.concurrency.content', 'tasks.concurrency.ai', 'tasks.concurrency.commercial'],
    revision = revision + 1,
    updated_at = clock_timestamp()
WHERE singleton
  AND "values" ?| ARRAY['tasks.concurrency.content', 'tasks.concurrency.ai', 'tasks.concurrency.commercial'];
