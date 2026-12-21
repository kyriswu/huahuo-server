SELECT 'content_asset_kind_recent' AS check_name, EXISTS (
  SELECT 1 FROM pg_index i
  JOIN pg_class idx ON idx.oid=i.indexrelid
  WHERE i.indrelid='public.content_assets'::regclass
    AND idx.relname='content_assets_kind_recent'
    AND i.indisvalid AND i.indisready
    AND pg_get_indexdef(i.indexrelid) LIKE '%(user_id, asset_kind, created_at DESC, content_asset_id DESC)%'
    AND pg_get_expr(i.indpred,i.indrelid) LIKE '%state%active%'
) AS ok;
