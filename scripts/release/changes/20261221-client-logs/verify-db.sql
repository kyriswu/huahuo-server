SELECT 'client_log_objects' AS check_name,
    to_regclass('public.client_logs') IS NOT NULL
    AND to_regclass('public.storage_upload_claims') IS NOT NULL
    AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='public.admin_users'::regclass
                 AND attname='can_read_client_logs' AND atttypid='boolean'::regtype AND attnotnull AND NOT attisdropped) AS ok
UNION ALL
SELECT 'client_log_indexes', count(*)=5 AND bool_and(indisvalid AND indisready)
  FROM pg_index WHERE indrelid='public.client_logs'::regclass
    AND indexrelid::regclass::text IN ('client_logs_pkey','client_logs_resource_id_key','client_logs_recent','client_logs_user_date','client_logs_cleanup')
UNION ALL
SELECT 'client_log_role_grants',
    has_table_privilege('huahuo_api','public.client_logs','INSERT')
    AND has_table_privilege('huahuo_api','public.storage_upload_claims','SELECT')
    AND has_table_privilege('huahuo_admin','public.client_logs','SELECT')
    AND NOT has_table_privilege('huahuo_admin','public.client_logs','INSERT')
    AND has_table_privilege('huahuo_worker','public.client_logs','DELETE')
    AND has_column_privilege('huahuo_worker','public.client_logs','cleanup_after','UPDATE')
    AND has_table_privilege('huahuo_worker','public.storage_upload_claims','SELECT')
UNION ALL
SELECT 'client_log_shared_runtime_permissions',
    CASE WHEN current_user='huahuo_normal' THEN
        has_table_privilege(current_user,'public.client_logs','SELECT')
        AND has_table_privilege(current_user,'public.client_logs','INSERT')
        AND has_table_privilege(current_user,'public.client_logs','DELETE')
        AND has_column_privilege(current_user,'public.client_logs','cleanup_after','UPDATE')
        AND has_table_privilege(current_user,'public.storage_upload_claims','SELECT')
        AND has_column_privilege(current_user,'public.admin_users','can_read_client_logs','SELECT')
    ELSE true END;
