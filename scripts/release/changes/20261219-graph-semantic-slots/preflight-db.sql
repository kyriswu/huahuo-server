SELECT 'asset_graph_0065_baseline' AS check_name,
  (SELECT max(version) FROM public.schema_migrations)=65
  AND to_regclass('public.asset_graph_fragments') IS NOT NULL
  AND to_regclass('public.asset_graph_mentions') IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM public.asset_graph_accounts WHERE lease_until>clock_timestamp()) AS ok;
