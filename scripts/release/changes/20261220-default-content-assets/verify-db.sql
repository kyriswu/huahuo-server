SELECT 'default_content_asset_tables' AS check_name,
  to_regclass('public.default_content_assets') IS NOT NULL
  AND to_regclass('public.default_content_asset_files') IS NOT NULL
  AND to_regclass('public.default_content_asset_versions') IS NOT NULL
  AND to_regclass('public.content_asset_read_parts') IS NOT NULL AS ok
UNION ALL
SELECT 'default_content_asset_columns', NOT EXISTS (
  SELECT 1 FROM (VALUES ('content_assets','default_asset_unedited','boolean'),('resources','default_asset_file_id','uuid'),('content_asset_parts','shared_default_version_id','uuid')) AS e(tbl,col,kind)
  WHERE NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid=to_regclass('public.'||e.tbl)
    AND a.attname=e.col AND a.atttypid=to_regtype(e.kind) AND NOT a.attisdropped))
UNION ALL
SELECT 'default_content_asset_permissions',
  has_table_privilege('huahuo_api','public.default_content_assets','SELECT')
  AND has_table_privilege('huahuo_api','public.default_content_asset_files','SELECT')
  AND NOT has_table_privilege('huahuo_api','public.default_content_assets','UPDATE')
  AND has_table_privilege('huahuo_admin','public.default_content_assets','INSERT')
  AND has_table_privilege('huahuo_admin','public.default_content_assets','UPDATE')
  AND NOT has_table_privilege('huahuo_admin','public.default_content_assets','DELETE')
  AND has_table_privilege('huahuo_admin','public.default_content_asset_versions','INSERT')
  AND has_table_privilege('huahuo_admin','public.default_content_asset_versions','SELECT')
  AND NOT has_table_privilege('huahuo_admin','public.default_content_asset_versions','UPDATE')
  AND NOT has_table_privilege('huahuo_admin','public.default_content_asset_versions','DELETE')
  AND has_table_privilege('huahuo_api','public.content_asset_read_parts','SELECT')
  AND has_table_privilege('huahuo_worker','public.content_asset_read_parts','SELECT')
  AND has_table_privilege('huahuo_admin','public.default_content_asset_files','INSERT')
  AND has_table_privilege('huahuo_admin','public.default_content_asset_files','SELECT')
UNION ALL
SELECT 'default_content_asset_resource_constraint', EXISTS (
  SELECT 1 FROM pg_constraint WHERE conrelid='public.resources'::regclass
    AND conname='resources_default_asset_file_check' AND convalidated);
