SELECT 'suggestions_retired' AS check_name, to_regclass('public.content_asset_tag_suggestions') IS NULL AS ok
UNION ALL SELECT 'schedule_windows_retired', to_regclass('public.task_schedule_windows') IS NULL
UNION ALL SELECT 'schedules_retired', to_regclass('public.task_schedules') IS NULL;
