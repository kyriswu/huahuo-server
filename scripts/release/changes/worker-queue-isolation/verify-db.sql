SELECT 'task_queues_isolated' AS check_name, EXISTS (
  SELECT 1 FROM pg_constraint
  WHERE conrelid = 'public.tasks'::regclass AND conname = 'tasks_queue_check' AND convalidated
    AND pg_get_constraintdef(oid) LIKE '%indexing%transcription%extraction%generation%maintenance%voiceprint%'
) AS ok
UNION ALL
SELECT 'queue_configuration_valid', EXISTS (
  SELECT 1 FROM public.runtime_configuration WHERE singleton
    AND NOT ("values" ?| ARRAY['tasks.concurrency.content', 'tasks.concurrency.ai', 'tasks.concurrency.commercial'])
)
