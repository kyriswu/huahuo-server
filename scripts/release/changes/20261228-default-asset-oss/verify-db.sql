SELECT 'default_original_storage_columns' AS check_name, count(*)=4 AS ok
FROM pg_attribute WHERE attrelid='public.default_content_asset_files'::regclass
 AND attname IN ('oss_key','oss_bucket','oss_size_bytes','oss_sha256') AND NOT attisdropped
UNION ALL SELECT 'default_original_storage_checks', count(*)=2
FROM pg_constraint WHERE convalidated AND
 ((conrelid='public.resources'::regclass AND conname='resources_default_asset_file_check')
 OR (conrelid='public.default_content_asset_files'::regclass AND conname='default_original_location'))
UNION ALL SELECT 'default_original_resource_index', EXISTS (
 SELECT FROM pg_index WHERE indexrelid='public.resources_default_asset_file'::regclass AND indisvalid)
UNION ALL SELECT 'default_original_no_foreign_keys', NOT EXISTS (
 SELECT FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace)
UNION ALL SELECT 'default_original_permissions',
 has_table_privilege('huahuo_api','public.default_content_asset_files','SELECT')
 AND has_table_privilege('huahuo_admin','public.default_content_asset_files','INSERT')
 AND NOT has_table_privilege('huahuo_admin','public.default_content_asset_files','UPDATE');
