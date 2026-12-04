SELECT 'home_banner_deletion_time' AS check_name, EXISTS (
  SELECT 1 FROM pg_catalog.pg_attribute
  WHERE attrelid = 'public.home_banners'::regclass AND attname = 'deleted_at'
    AND atttypid = 'timestamptz'::regtype AND NOT attisdropped AND NOT attnotnull
) AS ok
UNION ALL
SELECT 'deleted_banners_are_disabled', EXISTS (
  SELECT 1 FROM pg_constraint
  WHERE conrelid = 'public.home_banners'::regclass
    AND conname = 'home_banners_deleted_disabled' AND contype = 'c' AND convalidated
) AS ok;
