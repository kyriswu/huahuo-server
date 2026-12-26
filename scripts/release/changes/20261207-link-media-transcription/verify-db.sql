SELECT 'link_asr_constraints' AS check_name, count(*)=2 AS ok FROM pg_constraint
WHERE conrelid='public.funasr_jobs'::regclass AND convalidated
    AND conname IN ('funasr_jobs_input_owner', 'funasr_link_receipt_has_outcome')
UNION ALL
SELECT 'link_media_lookup_indexes', count(*)=2
FROM pg_index WHERE indexrelid IN ('public.link_media_parts_cleanup'::regclass, 'public.funasr_jobs_link_input'::regclass)
    AND indisvalid AND indisready
UNION ALL
SELECT 'link_media_worker_permissions',
    has_table_privilege('huahuo_worker','public.link_media_imports','INSERT')
    AND has_table_privilege('huahuo_worker','public.link_media_imports','SELECT')
    AND has_table_privilege('huahuo_worker','public.link_media_parts','INSERT')
    AND has_column_privilege('huahuo_worker','public.link_media_parts','asr_task_id','UPDATE')
    AND has_column_privilege('huahuo_worker','public.link_media_parts','cleanup_after','UPDATE')
UNION ALL
SELECT 'link_media_callback_and_recovery_permissions',
    has_table_privilege('huahuo_api','public.link_media_parts','SELECT')
    AND has_table_privilege('huahuo_scheduler','public.link_media_parts','SELECT')
UNION ALL
SELECT 'link_media_shared_runtime_permissions', CASE WHEN current_user='huahuo_normal' THEN
    has_table_privilege(current_user,'public.link_media_imports','INSERT')
    AND has_table_privilege(current_user,'public.link_media_parts','INSERT')
    AND has_column_privilege(current_user,'public.link_media_parts','cleanup_after','UPDATE')
    AND has_column_privilege(current_user,'public.funasr_jobs','link_task_id','INSERT')
    ELSE true END;
