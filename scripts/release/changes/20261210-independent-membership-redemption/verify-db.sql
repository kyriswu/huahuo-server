WITH expected_index(table_name, index_name) AS (
  VALUES ('membership_grants', 'membership_grants_pkey'), ('membership_grants', 'membership_grants_user_created'),
    ('redemption_codes', 'redemption_codes_pkey'),
    ('redemption_codes', 'redemption_codes_grant_id_key'), ('redemption_codes', 'redemption_codes_created_code')
), redemption_grants AS (
  SELECT g.grantee, g.privilege_type, g.is_grantable, NULL::name AS column_name
  FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) g
  WHERE c.oid = 'public.redemption_codes'::regclass
  UNION ALL
  SELECT g.grantee, g.privilege_type, g.is_grantable, a.attname
  FROM pg_attribute a CROSS JOIN LATERAL aclexplode(a.attacl) g
  WHERE a.attrelid = 'public.redemption_codes'::regclass AND a.attnum > 0 AND NOT a.attisdropped
), expected_admin_grants(privilege_type, column_name) AS (
  VALUES ('SELECT', 'redemption_code'), ('SELECT', 'grant_days'), ('SELECT', 'grant_id'), ('SELECT', 'created_at'),
    ('INSERT', 'redemption_code'), ('INSERT', 'grant_days')
)
SELECT 'recorder_membership_indexes' AS check_name, to_regclass('public.member') IS NULL
AND to_regclass('public.recorder_redemption_codes') IS NULL AND NOT EXISTS (
  SELECT 1 FROM expected_index e
  WHERE NOT EXISTS (
    SELECT 1 FROM pg_class t
    JOIN pg_index ix ON ix.indrelid=t.oid AND ix.indisvalid
    JOIN pg_class i ON i.oid=ix.indexrelid AND i.relname=e.index_name
    WHERE t.relnamespace='public'::regnamespace AND t.relname=e.table_name
  )
) AS ok
UNION ALL
SELECT 'redemption_code_columns', EXISTS (
  SELECT 1 FROM pg_attribute WHERE attrelid = 'public.redemption_codes'::regclass
    AND attname = 'grant_days' AND atttypid = 'integer'::regtype AND attnotnull AND NOT atthasdef AND NOT attisdropped
) AND NOT EXISTS (
  SELECT 1 FROM pg_attribute WHERE attrelid = 'public.redemption_codes'::regclass
    AND attname = 'device_id' AND NOT attisdropped
)
UNION ALL
SELECT 'recorder_membership_api_permissions', bool_and(
  has_table_privilege(role_oid, 'public.membership_grants', 'SELECT')
  AND has_table_privilege(role_oid, 'public.membership_grants', 'INSERT')
  AND has_table_privilege(role_oid, 'public.redemption_codes', 'SELECT')
  AND has_column_privilege(role_oid, 'public.redemption_codes', 'grant_id', 'UPDATE')
  AND has_column_privilege(role_oid, 'public.redemption_codes', 'updated_at', 'UPDATE')
  AND NOT has_column_privilege(role_oid, 'public.redemption_codes', 'redemption_code', 'UPDATE')
  AND NOT has_column_privilege(role_oid, 'public.redemption_codes', 'grant_days', 'UPDATE')
  AND NOT has_table_privilege(role_oid, 'public.redemption_codes', 'INSERT, UPDATE, DELETE, TRUNCATE')
  AND NOT has_column_privilege(role_oid, 'public.redemption_codes', 'grant_id', 'INSERT')
  AND NOT has_column_privilege(role_oid, 'public.redemption_codes', 'created_at', 'INSERT')
  AND NOT has_column_privilege(role_oid, 'public.redemption_codes', 'updated_at', 'INSERT')
  AND has_column_privilege(role_oid, 'public.redemption_codes', 'redemption_code', 'INSERT') = shared_runtime
  AND has_column_privilege(role_oid, 'public.redemption_codes', 'grant_days', 'INSERT') = shared_runtime
)
FROM (
  SELECT 'huahuo_api'::regrole::oid AS role_oid, false AS shared_runtime
  UNION ALL
  SELECT current_user::regrole::oid, true WHERE current_user = 'huahuo_normal'
) api_roles
UNION ALL
-- RDS can give a platform administrator inherited access independently of the release ACLs.
SELECT 'redemption_admin_permissions', NOT EXISTS (
  SELECT 1 FROM expected_admin_grants e
  WHERE NOT EXISTS (
    SELECT 1 FROM redemption_grants g
    WHERE g.grantee = 'huahuo_admin'::regrole AND g.column_name = e.column_name
      AND g.privilege_type = e.privilege_type AND NOT g.is_grantable
  )
) AND NOT EXISTS (
  SELECT 1 FROM redemption_grants g
  WHERE g.grantee = 'huahuo_admin'::regrole AND (
    g.is_grantable OR NOT EXISTS (
      SELECT 1 FROM expected_admin_grants e WHERE e.privilege_type = g.privilege_type AND e.column_name = g.column_name
    )
  )
) AND (
  current_user <> 'huahuo_admin' OR (
    NOT has_table_privilege('public.redemption_codes', 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE')
    AND NOT has_any_column_privilege('public.redemption_codes', 'UPDATE')
    AND NOT has_column_privilege('public.redemption_codes', 'grant_id', 'INSERT')
    AND NOT has_column_privilege('public.redemption_codes', 'created_at', 'INSERT')
    AND NOT has_column_privilege('public.redemption_codes', 'updated_at', 'INSERT, SELECT')
  )
)
UNION ALL
SELECT 'recorder_membership_private_codes', NOT EXISTS (
  SELECT 1 FROM redemption_grants
  WHERE grantee IN (0, 'huahuo_worker'::regrole, 'huahuo_scheduler'::regrole)
)
AND (
  current_user NOT IN ('huahuo_worker', 'huahuo_scheduler')
  OR NOT has_any_column_privilege('public.redemption_codes', 'SELECT, INSERT, UPDATE')
)
UNION ALL
SELECT 'voiceprint_membership_switch', EXISTS (
  SELECT 1 FROM pg_attribute WHERE attrelid='public.account_memberships'::regclass
    AND attname='voiceprint_enabled' AND atttypid='boolean'::regtype AND attnotnull AND atthasdef AND NOT attisdropped
)
UNION ALL
SELECT 'voiceprint_owner_indexes', EXISTS (
  SELECT 1 FROM pg_index WHERE indrelid='public.voiceprints'::regclass
    AND indexrelid='public.voiceprints_owner'::regclass AND indisvalid
) AND EXISTS (
  SELECT 1 FROM pg_index WHERE indrelid='public.voiceprints'::regclass
    AND indexrelid='public.voiceprints_one_self'::regclass AND indisvalid AND indisunique AND indpred IS NOT NULL
)
UNION ALL
SELECT 'voiceprint_runtime_grants', has_column_privilege('huahuo_api', 'public.voiceprints', 'display_name', 'UPDATE')
  AND NOT has_column_privilege('huahuo_api', 'public.voiceprints', 'template_ciphertext', 'SELECT')
  AND has_column_privilege('huahuo_worker', 'public.voiceprints', 'template_ciphertext', 'INSERT')
  AND has_table_privilege('huahuo_worker', 'public.resource_refs', 'DELETE')
  AND has_table_privilege('huahuo_worker', 'public.storage_jobs', 'INSERT');
