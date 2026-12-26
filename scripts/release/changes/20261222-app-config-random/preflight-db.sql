SELECT 'previous_migrations' AS check_name, (max(version) = 79 AND count(*) = 79) AS ok
FROM public.schema_migrations
UNION ALL
SELECT 'app_config_random_column_absent', NOT EXISTS (
  SELECT 1 FROM pg_attribute WHERE attrelid = 'public.app_configs'::regclass
    AND attname = 'random_fields' AND NOT attisdropped
)
UNION ALL
SELECT 'drain_budget', EXISTS (
  SELECT 1 FROM public.runtime_configuration WHERE singleton
    AND COALESCE(("values"->>'deployment.drainTimeoutMs')::integer, 600000) BETWEEN 600000 AND 3600000
);
