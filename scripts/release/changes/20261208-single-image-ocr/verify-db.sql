SELECT 'single_image_ocr_job_access' AS check_name,
       has_table_privilege('huahuo_api', 'public.content_jobs', 'INSERT')
       AND has_table_privilege('huahuo_api', 'public.content_jobs', 'SELECT')
       AND has_column_privilege('huahuo_worker', 'public.content_jobs', 'outcome', 'UPDATE')
       AND has_column_privilege('huahuo_worker', 'public.document_parse_callbacks', 'result', 'SELECT')
       AND has_column_privilege('huahuo_worker', 'public.content_assets', 'initial_outline_pending', 'SELECT') AS ok;
