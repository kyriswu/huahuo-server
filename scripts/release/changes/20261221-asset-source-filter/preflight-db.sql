SELECT 'asset_source_0074_baseline' AS check_name,
  (SELECT max(version) FROM public.schema_migrations)=74
  AND to_regclass('public.content_assets_source_recent') IS NULL AS ok;
