SELECT 'graph_source_evidence' AS check_name, EXISTS (
  SELECT 1 FROM pg_attribute
  WHERE attrelid='public.asset_graph_sources'::regclass AND attname='evidence'
    AND atttypid='text'::regtype AND NOT attisdropped
) AS ok
UNION ALL
SELECT 'graph_fragment_index', EXISTS (
  SELECT 1 FROM pg_index WHERE indexrelid='public.asset_graph_fragments_lookup'::regclass
    AND indisvalid AND indisready
)
UNION ALL
SELECT 'graph_fragment_permissions',
  has_table_privilege('huahuo_worker','public.asset_graph_fragments','SELECT')
  AND has_table_privilege('huahuo_worker','public.asset_graph_fragments','INSERT')
  AND has_table_privilege('huahuo_worker','public.asset_graph_fragments','DELETE');
