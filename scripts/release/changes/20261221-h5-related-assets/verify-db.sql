SELECT 'graph_recommendations_outgoing_index' AS check_name, EXISTS (
  SELECT 1 FROM pg_index i
  WHERE i.indrelid = 'public.asset_graph_recommendations'::regclass
    AND i.indisprimary AND i.indisvalid AND i.indisready
    AND pg_get_indexdef(i.indexrelid) LIKE '%(user_id, src, dst)%'
) AS ok
UNION ALL
SELECT 'graph_recommendations_incoming_index', EXISTS (
  SELECT 1 FROM pg_index i
  WHERE i.indrelid = 'public.asset_graph_recommendations'::regclass
    AND i.indisvalid AND i.indisready
    AND pg_get_indexdef(i.indexrelid) LIKE '%(user_id, dst, src)%'
)
UNION ALL
SELECT 'graph_recommendations_api_readable',
  current_user NOT IN ('huahuo_api', 'huahuo_normal')
  OR has_table_privilege(current_user, 'public.asset_graph_recommendations', 'SELECT');
