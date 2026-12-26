SELECT 'graph_topology_columns' AS check_name,
  has_column_privilege('huahuo_api','public.asset_graph_recommendations','display_priority','SELECT')
  AND has_column_privilege('huahuo_api','public.content_assets','title','SELECT')
  AND has_column_privilege('huahuo_api','public.content_assets','state','SELECT')
  AND has_column_privilege('huahuo_api','public.content_assets','asset_kind','SELECT')
  AND has_column_privilege('huahuo_worker','public.asset_graph_recommendations','display_priority','INSERT') AS ok
UNION ALL
SELECT 'graph_topology_indexes',
  count(*)=3 AND bool_and(indisvalid)
  FROM pg_index
  WHERE indexrelid IN (
    to_regclass('public.content_assets_graph_recent'),
    to_regclass('public.asset_graph_recommendations_pkey'),
    to_regclass('public.asset_graph_recommendations_reverse_priority')
  );
