SELECT 'app_review_runtime_configuration' AS check_name,
       (SELECT count(*) = 1 FROM public.runtime_configuration WHERE singleton AND jsonb_typeof("values") = 'object')
       AND has_table_privilege('huahuo_api', 'public.runtime_configuration', 'SELECT')
       AND has_table_privilege('huahuo_worker', 'public.runtime_configuration', 'SELECT')
       AND has_table_privilege('huahuo_scheduler', 'public.runtime_configuration', 'SELECT')
       AND has_table_privilege('huahuo_admin', 'public.runtime_configuration', 'UPDATE') AS ok;
