-- Existing banners stay visible until an administrator deletes them.
ALTER TABLE public.home_banners
  ADD COLUMN deleted_at timestamptz,
  ADD CONSTRAINT home_banners_deleted_disabled CHECK (deleted_at IS NULL OR NOT enabled);
