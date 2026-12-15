SELECT 'admin_document_file_metadata' AS check_name,
  has_table_privilege('huahuo_admin', 'public.admin_document_asset_parse_files', 'SELECT')
  AND NOT has_column_privilege('huahuo_admin', 'public.task_inputs', 'body', 'SELECT') AS ok;
