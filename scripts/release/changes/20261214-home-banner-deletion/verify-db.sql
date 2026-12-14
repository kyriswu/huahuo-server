SELECT 'home_banner_deletion_column' AS check_name, EXISTS (
  SELECT 1 FROM pg_attribute
  WHERE attrelid = 'public.home_banners'::regclass AND attname = 'deleted_at'
    AND atttypid = 'timestamptz'::regtype AND NOT attnotnull AND NOT attisdropped
) AS ok
UNION ALL
SELECT 'home_banner_deleted_state_check', EXISTS (
  SELECT 1 FROM pg_constraint
  WHERE conrelid = 'public.home_banners'::regclass AND conname = 'home_banners_deleted_state_check'
    AND contype = 'c' AND convalidated
);
