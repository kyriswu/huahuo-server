SELECT 'api_title_input_update' AS check_name, has_column_privilege('huahuo_api','public.task_inputs','body','UPDATE') AS ok
UNION ALL SELECT 'worker_title_input_update', has_column_privilege('huahuo_worker','public.task_inputs','body','UPDATE');
