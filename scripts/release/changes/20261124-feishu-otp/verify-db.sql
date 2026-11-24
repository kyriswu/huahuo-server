SELECT 'migration_history_runtime_permissions' AS check_name,
       has_table_privilege('public.schema_migrations', 'SELECT')
       AND (current_user <> 'huahuo_normal'
            OR NOT has_table_privilege('public.schema_migrations', 'INSERT, UPDATE, DELETE, TRUNCATE')) AS ok;
