SELECT 'app_config_random_fields' AS check_name, EXISTS (
  SELECT 1 FROM pg_attribute WHERE attrelid = 'public.app_configs'::regclass
    AND attname = 'random_fields' AND atttypid = 'jsonb'::regtype AND NOT attnotnull AND NOT attisdropped
) AS ok
UNION ALL
SELECT 'app_config_reader', has_column_privilege('huahuo_api', 'public.app_configs', 'random_fields', 'SELECT')
UNION ALL
SELECT 'app_config_publisher', has_column_privilege('huahuo_admin', 'public.app_configs', 'random_fields', 'UPDATE');
