SELECT 'queue_baseline' AS check_name, EXISTS (
  SELECT 1 FROM pg_constraint
  WHERE conrelid = 'public.tasks'::regclass AND conname = 'tasks_queue_check'
    AND pg_get_constraintdef(oid) LIKE '%commercial%'
) AS ok
