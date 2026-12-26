SELECT 'admin_document_file_metadata' AS check_name,
  has_table_privilege('huahuo_admin', 'public.admin_document_asset_parse_files', 'SELECT')
  AND (SELECT array_agg(attname::text ORDER BY attnum)
       FROM pg_attribute
       WHERE attrelid='public.admin_document_asset_parse_files'::regclass
         AND attnum>0 AND NOT attisdropped) = ARRAY['task_id','user_id','file_name'] AS ok;
