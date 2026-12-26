-- Bound a chronological page for each selected kind, including sparse or
-- absent kinds on large accounts. The existing graph_recent index covers
-- the unfiltered page. No row changes or data backfill are required.
CREATE INDEX content_assets_kind_recent
  ON public.content_assets(user_id, asset_kind, created_at DESC, content_asset_id DESC)
  WHERE state='active';
