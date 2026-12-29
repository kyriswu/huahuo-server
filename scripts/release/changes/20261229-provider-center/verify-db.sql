SELECT 'external_links_identity' AS check_name,
  EXISTS (SELECT FROM pg_constraint WHERE conrelid='public.external_links'::regclass
    AND conname='external_links_target' AND contype='u'
    AND pg_get_constraintdef(oid)='UNIQUE (platform, platform_item_id, part_id, access_scope)') AS ok
UNION ALL
SELECT 'external_link_permissions',
  has_table_privilege('huahuo_api','public.external_link_articles','SELECT')
  AND has_table_privilege('huahuo_api','public.external_links','SELECT')
  AND has_table_privilege('huahuo_api','public.external_links','INSERT')
  AND has_column_privilege('huahuo_api','public.external_links','access_url','UPDATE')
  AND has_column_privilege('huahuo_api','public.external_links','updated_at','UPDATE')
  AND NOT has_column_privilege('huahuo_api','public.external_links','access_scope','UPDATE')
  AND NOT has_table_privilege('huahuo_worker','public.external_links','SELECT')
UNION ALL
SELECT 'provider_routes',
  EXISTS (SELECT FROM pg_constraint WHERE conrelid='public.collection_config'::regclass
    AND conname='collection_config_schedule_only' AND contype='c' AND convalidated)
  AND EXISTS (SELECT FROM public.runtime_configuration WHERE singleton)
  AND has_table_privilege('huahuo_worker','public.runtime_configuration','SELECT')
  AND has_table_privilege('huahuo_scheduler','public.runtime_configuration','SELECT')
  AND NOT EXISTS (SELECT FROM pg_constraint WHERE connamespace='public'::regnamespace AND contype='f')
