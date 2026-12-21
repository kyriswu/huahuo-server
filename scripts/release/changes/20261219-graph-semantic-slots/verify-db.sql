SELECT 'asset_graph_semantic_index' AS check_name,
  to_regclass('public.asset_graph_mentions') IS NULL AND to_regclass('public.asset_graph_fragments') IS NULL
  AND to_regclass('public.asset_graph_profiles') IS NULL AND to_regclass('public.asset_graph_edges') IS NULL
  AND to_regclass('public.asset_graph_current_source') IS NOT NULL
  AND to_regclass('public.asset_graph_retired_source') IS NOT NULL
  AND to_regclass('public.asset_graph_recommendations') IS NOT NULL
  AND has_column_privilege('huahuo_worker','public.asset_graph_sources','semantics','SELECT')
  AND has_column_privilege('huahuo_api','public.asset_graph_sources','retire_at','UPDATE')
  AND NOT has_column_privilege('huahuo_api','public.asset_graph_sources','semantics','SELECT') AS ok;
