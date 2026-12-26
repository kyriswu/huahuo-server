SELECT 'asset_graph_display_priority' AS check_name,
  EXISTS (SELECT 1 FROM pg_attribute
    WHERE attrelid='public.asset_graph_recommendations'::regclass AND attname='display_priority'
      AND atttypid='smallint'::regtype AND attnotnull AND atthasdef AND NOT attisdropped)
  AND EXISTS (SELECT 1 FROM pg_constraint
    WHERE conrelid='public.asset_graph_recommendations'::regclass
      AND conname='asset_graph_recommendations_display_priority_check' AND convalidated)
  AND EXISTS (SELECT 1 FROM pg_index
    WHERE indexrelid=to_regclass('public.asset_graph_recommendations_reverse_priority') AND indisvalid)
  AND has_column_privilege('huahuo_api','public.asset_graph_recommendations','display_priority','SELECT')
  AND has_column_privilege('huahuo_worker','public.asset_graph_recommendations','display_priority','INSERT')
  AND has_column_privilege('huahuo_worker','public.asset_graph_recommendations','display_priority','UPDATE') AS ok;
