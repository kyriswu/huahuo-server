SELECT 'asset_graph_tables_and_views' AS check_name,
  to_regclass('public.asset_graph_accounts') IS NOT NULL
  AND to_regclass('public.asset_graph_profiles') IS NOT NULL
  AND to_regclass('public.asset_graph_edges') IS NOT NULL
  AND to_regclass('public.asset_graph_visible_profiles') IS NOT NULL
  AND to_regclass('public.asset_graph_visible_edges') IS NOT NULL AS ok
UNION ALL
SELECT 'asset_graph_indexes',
  (SELECT count(*) = 4 FROM pg_index
   WHERE indisvalid AND indexrelid IN (
     to_regclass('public.content_events_graph_due'),
     to_regclass('public.asset_graph_document_profiles'),
     to_regclass('public.asset_graph_edges_hi'),
     to_regclass('public.content_assets_graph_recent')))
UNION ALL
SELECT 'asset_graph_worker_and_api_permissions',
  has_table_privilege('huahuo_api', 'public.asset_graph_visible_edges', 'SELECT')
  AND has_table_privilege('huahuo_worker', 'public.asset_graph_visible_profiles', 'SELECT')
  AND has_table_privilege('huahuo_worker', 'public.asset_graph_edges', 'INSERT')
  AND has_column_privilege('huahuo_worker', 'public.content_events', 'graph_due_at', 'UPDATE');
