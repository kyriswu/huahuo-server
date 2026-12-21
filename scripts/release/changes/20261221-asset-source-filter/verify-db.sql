SELECT 'asset_source_paging_index' AS check_name, EXISTS (
  SELECT 1 FROM pg_index i
  WHERE i.indrelid='public.content_assets'::regclass
    AND i.indexrelid=to_regclass('public.content_assets_source_recent')
    AND i.indisvalid AND i.indisready
    AND pg_get_indexdef(i.indexrelid) LIKE '%(user_id, source_kind, created_at DESC, content_asset_id DESC)%'
    AND pg_get_expr(i.indpred,i.indrelid) LIKE '%state%active%'
) AS ok
UNION ALL
SELECT 'asset_filter_config_api_readable',
  current_user NOT IN ('huahuo_api','huahuo_normal')
  OR has_table_privilege(current_user, 'public.app_configs', 'SELECT')
UNION ALL
SELECT 'no_business_foreign_keys', NOT EXISTS (
  SELECT 1 FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace
);
