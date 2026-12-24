SELECT 'world_asr_parts' AS check_name,
  has_table_privilege('huahuo_worker','public.world_asr_parts','SELECT')
  AND has_table_privilege('huahuo_worker','public.world_asr_parts','INSERT')
  AND has_table_privilege('huahuo_worker','public.world_asr_parts','UPDATE')
  AND has_table_privilege('huahuo_worker','public.world_asr_parts','DELETE')
  AND has_column_privilege('huahuo_scheduler','public.world_asr_parts','task_id','SELECT')
  AND NOT has_column_privilege('huahuo_scheduler','public.world_asr_parts','object_version','SELECT')
  AND NOT has_any_column_privilege('huahuo_api','public.world_asr_parts','SELECT,INSERT,UPDATE')
  AND NOT has_any_column_privilege('huahuo_admin','public.world_asr_parts','SELECT,INSERT,UPDATE') AS ok
UNION ALL
SELECT 'world_asr_owners',
  has_column_privilege('huahuo_worker','public.world_ingest_items','asr_material','UPDATE')
  AND NOT has_column_privilege('huahuo_scheduler','public.world_ingest_items','asr_material','SELECT')
  AND NOT has_column_privilege('huahuo_worker','public.world_ingest_items','source_key','UPDATE')
  AND has_column_privilege('huahuo_api','public.funasr_jobs','world_article_id','SELECT')
  AND has_column_privilege('huahuo_worker','public.funasr_allocations','world_only','INSERT')
  AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid='public.funasr_jobs_world_waiting'::regclass AND indisvalid)
  AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE connamespace='public'::regnamespace AND contype='f');
