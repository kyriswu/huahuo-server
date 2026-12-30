SELECT 'external_links_identity' AS check_name,
  EXISTS (SELECT FROM pg_constraint c JOIN pg_index i ON i.indexrelid=c.conindid
    WHERE c.conrelid='public.external_links'::regclass AND c.contype='u'
      AND c.conname='external_links_target' AND i.indisvalid AND i.indisready
      AND pg_get_constraintdef(c.oid)='UNIQUE (platform, platform_item_id, part_id, access_scope)')
  AND EXISTS (SELECT FROM pg_index WHERE indrelid='public.external_links'::regclass
    AND indisprimary AND indisvalid AND indisready AND pg_get_indexdef(indexrelid,1,true)='id') AS ok
UNION ALL
SELECT 'external_links_api_access',
  has_table_privilege('huahuo_api','public.external_links','SELECT')
  AND has_table_privilege('huahuo_api','public.external_links','INSERT')
  AND has_column_privilege('huahuo_api','public.external_links','access_url','UPDATE')
  AND has_column_privilege('huahuo_api','public.external_links','updated_at','UPDATE')
  AND NOT has_column_privilege('huahuo_api','public.external_links','access_scope','UPDATE')
  AND NOT has_table_privilege('huahuo_worker','public.external_links','SELECT')
  AND NOT has_table_privilege('huahuo_worker','public.external_links','INSERT')
  AND NOT has_column_privilege('huahuo_worker','public.external_links','access_url','UPDATE')
UNION ALL
SELECT 'external_links_provider_settings',
  has_table_privilege('huahuo_worker','public.runtime_configuration','SELECT')
  AND EXISTS (SELECT FROM public.runtime_configuration WHERE singleton)
