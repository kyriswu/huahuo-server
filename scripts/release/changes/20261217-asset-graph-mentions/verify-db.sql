SELECT 'asset_graph_sources_and_mentions' AS check_name,
  to_regclass('public.asset_graph_sources') IS NOT NULL
  AND to_regclass('public.asset_graph_mentions') IS NOT NULL
  AND to_regclass('public.asset_graph_recommendations') IS NOT NULL AS ok
UNION ALL
SELECT 'asset_graph_indexes', count(*)=3 AND bool_and(indisvalid)
  FROM pg_index WHERE indexrelid IN (
    to_regclass('public.asset_graph_mentions_lookup'),
    to_regclass('public.asset_graph_recommendations_reverse'),
    to_regclass('public.content_events_graph_due'))
UNION ALL
SELECT 'asset_graph_receipt_outcome', EXISTS (
  SELECT 1 FROM pg_attribute WHERE attrelid='public.content_events'::regclass
   AND attname='graph_outcome' AND NOT attisdropped)
UNION ALL
SELECT 'asset_graph_recommendations_pair_only', count(*)=3 AND bool_and(attname IN ('user_id','src','dst'))
  FROM pg_attribute WHERE attrelid='public.asset_graph_recommendations'::regclass AND attnum>0 AND NOT attisdropped
UNION ALL
SELECT 'asset_graph_worker_permissions',
  bool_and(has_table_privilege('huahuo_worker','public.' || t.name,p.privilege))
  AND has_column_privilege('huahuo_worker','public.content_events','graph_outcome','UPDATE')
  FROM (VALUES ('asset_graph_sources'),('asset_graph_mentions'),('asset_graph_recommendations')) t(name)
  CROSS JOIN (VALUES ('INSERT'),('UPDATE'),('DELETE'),('SELECT')) p(privilege)
UNION ALL
SELECT 'asset_graph_api_read_only',
  has_table_privilege('huahuo_api','public.asset_graph_recommendations','SELECT')
  AND NOT has_table_privilege('huahuo_api','public.asset_graph_recommendations','INSERT, UPDATE, DELETE')
  AND NOT has_table_privilege('huahuo_api','public.asset_graph_mentions','SELECT')
  AND NOT has_table_privilege('huahuo_api','public.asset_graph_sources','SELECT');
