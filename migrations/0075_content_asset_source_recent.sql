-- Seek a user's active assets by source and the existing creation-time cursor.
-- A non-unique index leaves old rows and writes valid. Build while writers are drained.
CREATE INDEX content_assets_source_recent
  ON public.content_assets(user_id, source_kind, created_at DESC, content_asset_id DESC)
  WHERE state='active';
