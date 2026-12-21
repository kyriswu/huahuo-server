WITH expected_grants(relation,column_name,role_name,privilege_type) AS (
    VALUES
        ('client_logs',NULL,'huahuo_api','SELECT'),
        ('client_logs',NULL,'huahuo_api','INSERT'),
        ('client_logs',NULL,'huahuo_admin','SELECT'),
        ('client_logs',NULL,'huahuo_worker','SELECT'),
        ('client_logs',NULL,'huahuo_worker','DELETE'),
        ('client_logs','cleanup_after','huahuo_worker','UPDATE'),
        ('storage_upload_claims',NULL,'huahuo_api','SELECT'),
        ('storage_upload_claims',NULL,'huahuo_worker','SELECT')
), relations AS (
    SELECT oid,relname::text AS relation,relacl FROM pg_class
      WHERE relnamespace='public'::regnamespace
        AND relname IN (SELECT relation FROM expected_grants)
), declared_grants AS (
    SELECT relation,NULL::text AS column_name,g.* FROM relations
      CROSS JOIN LATERAL aclexplode(relacl) g
      WHERE g.grantee IN (0,'huahuo_api'::regrole,'huahuo_admin'::regrole,'huahuo_worker'::regrole,'huahuo_scheduler'::regrole)
    UNION ALL
    SELECT relation,a.attname::text,g.* FROM relations
      JOIN pg_attribute a ON a.attrelid=relations.oid AND a.attnum>0 AND NOT a.attisdropped
      CROSS JOIN LATERAL aclexplode(a.attacl) g
      WHERE g.grantee IN (0,'huahuo_api'::regrole,'huahuo_admin'::regrole,'huahuo_worker'::regrole,'huahuo_scheduler'::regrole)
)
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
-- Compare the direct migration ACL. Platform roles may inherit unrelated RDS
-- privileges; the actual shared runtime's permissions are checked separately.
SELECT 'client_log_role_grants',
    NOT EXISTS (
        SELECT 1 FROM expected_grants e FULL JOIN declared_grants g
          ON e.relation=g.relation AND e.column_name IS NOT DISTINCT FROM g.column_name
          AND e.role_name::regrole=g.grantee AND e.privilege_type=g.privilege_type
        WHERE e.role_name IS NULL OR g.grantee IS NULL OR g.is_grantable
          OR g.grantor <> 'huahuo_migrator'::regrole
    )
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
