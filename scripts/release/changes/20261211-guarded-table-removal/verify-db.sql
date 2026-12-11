SELECT 'migration_history_at_0032' AS check_name,
       (SELECT max(version) FROM public.schema_migrations) = 32 AS ok;
