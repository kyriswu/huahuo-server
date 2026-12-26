SELECT 'asset_outline_profile' AS check_name,
  EXISTS (
    SELECT 1 FROM pg_attribute a
    WHERE a.attrelid=to_regclass('public.asset_graph_profiles') AND a.attname='has_outline'
      AND a.atttypid='boolean'::regtype AND a.attnotnull AND NOT a.attisdropped
  ) AND EXISTS (
    SELECT 1 FROM pg_index WHERE indexrelid=to_regclass('public.asset_graph_indexed_outlines') AND indisvalid
  ) AS ok
UNION ALL
SELECT 'asset_outline_graph_access',
  has_table_privilege('huahuo_api','public.asset_graph_visible_edges','SELECT')
  AND has_table_privilege('huahuo_worker','public.asset_graph_visible_profiles','SELECT')
  AND has_column_privilege('huahuo_worker','public.asset_graph_profiles','has_outline','UPDATE');
