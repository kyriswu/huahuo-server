SELECT 'app_config_deleted_at' AS check_name, EXISTS (
  SELECT 1 FROM pg_attribute
  WHERE attrelid = 'public.app_configs'::regclass AND attname = 'deleted_at'
    AND atttypid = 'timestamptz'::regtype AND NOT attnotnull AND NOT attisdropped
) AS ok
UNION ALL
SELECT 'app_config_deleted_state_check', EXISTS (
  SELECT 1 FROM pg_constraint
  WHERE conrelid = 'public.app_configs'::regclass AND conname = 'app_configs_deleted_state_check'
    AND contype = 'c' AND convalidated
)
UNION ALL
SELECT 'app_config_primary_key', EXISTS (
  SELECT 1 FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
  WHERE i.indrelid = 'public.app_configs'::regclass AND i.indisprimary
    AND i.indisvalid AND i.indnkeyatts = 1 AND a.attname = 'key'
)
UNION ALL
SELECT 'business_schema_foreign_keys', NOT EXISTS (
  SELECT 1 FROM pg_constraint WHERE connamespace = 'public'::regnamespace AND contype = 'f'
);
