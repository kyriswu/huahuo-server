SELECT 'video_preparation_task_kind' AS check_name, EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid='public.tasks'::regclass AND conname='tasks_check'
      AND convalidated AND pg_get_constraintdef(oid) LIKE '%content-asset.prepare-video-audio%'
) AS ok
UNION ALL
SELECT 'video_preparation_indexes', count(*)=4
FROM pg_index WHERE indrelid='public.video_transcription_jobs'::regclass AND indisvalid AND indisready
AND (indisunique OR indexrelid IN ('public.video_transcription_jobs_asset'::regclass, 'public.video_transcription_jobs_cleanup'::regclass))
UNION ALL
SELECT 'video_role_access', CASE current_user
    WHEN 'huahuo_api' THEN has_table_privilege(current_user,'public.video_transcription_jobs','INSERT')
        AND has_column_privilege(current_user,'public.video_transcription_jobs','cleanup_after','UPDATE')
    WHEN 'huahuo_worker' THEN has_table_privilege(current_user,'public.resources','INSERT')
        AND has_table_privilege(current_user,'public.resource_refs','INSERT')
        AND has_column_privilege(current_user,'public.video_transcription_jobs','output_version','UPDATE')
    WHEN 'huahuo_scheduler' THEN has_column_privilege(current_user,'public.video_transcription_jobs','cleanup_after','UPDATE')
        AND has_column_privilege(current_user,'public.content_assets','processing_status','UPDATE')
    WHEN 'huahuo_normal' THEN has_table_privilege(current_user,'public.video_transcription_jobs','SELECT')
        AND has_table_privilege(current_user,'public.video_transcription_jobs','INSERT')
        AND has_column_privilege(current_user,'public.video_transcription_jobs','cleanup_after','UPDATE')
        AND has_column_privilege(current_user,'public.video_transcription_jobs','output_version','UPDATE')
        AND has_table_privilege(current_user,'public.resources','INSERT')
        AND has_table_privilege(current_user,'public.resource_refs','INSERT')
        AND has_column_privilege(current_user,'public.content_assets','processing_status','UPDATE')
    ELSE true END;
