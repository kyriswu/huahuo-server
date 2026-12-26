SELECT 'voiceprint_receipt_progress' AS check_name, count(*) = 6 AS ok
FROM pg_attribute
WHERE attrelid = 'public.funasr_jobs'::regclass AND NOT attisdropped
  AND attname IN ('transcript','asset_applied','speaker_links','voiceprint_clips','voiceprint_match_offset','voiceprint_retry_offsets')
UNION ALL
SELECT 'voiceprint_match_source_index', EXISTS (
  SELECT 1 FROM pg_index
  WHERE indexrelid = 'public.tasks_voiceprint_match_source'::regclass AND indisvalid AND indisready
)
UNION ALL
SELECT 'voiceprint_task_input_permissions',
  has_table_privilege('huahuo_api','public.task_inputs','SELECT')
  AND has_table_privilege('huahuo_api','public.task_inputs','INSERT')
  AND has_table_privilege('huahuo_worker','public.task_inputs','SELECT')
  AND has_table_privilege('huahuo_worker','public.task_inputs','INSERT')
UNION ALL
SELECT 'voiceprint_receipt_permissions',
  has_table_privilege('huahuo_api','public.funasr_jobs','UPDATE')
  AND has_table_privilege('huahuo_worker','public.funasr_jobs','UPDATE');
