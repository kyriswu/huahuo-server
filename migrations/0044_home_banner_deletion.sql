-- Older App list queries already ignore disabled rows.
ALTER TABLE public.home_banners
  ADD COLUMN deleted_at timestamptz,
  ADD CONSTRAINT home_banners_deleted_state_check CHECK (deleted_at IS NULL OR NOT enabled);
