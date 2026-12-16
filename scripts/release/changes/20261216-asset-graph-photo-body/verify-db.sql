SELECT 'asset_graph_photo_body' AS check_name,
  position('''image''' IN pg_get_viewdef('public.asset_graph_visible_profiles'::regclass)) > 0
  AND position('image/%' IN pg_get_viewdef('public.asset_graph_visible_profiles'::regclass)) > 0
  AND has_table_privilege('huahuo_api','public.asset_graph_visible_edges','SELECT')
  AND has_table_privilege('huahuo_worker','public.asset_graph_visible_profiles','SELECT') AS ok;
