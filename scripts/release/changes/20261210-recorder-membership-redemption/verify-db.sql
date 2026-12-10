WITH expected_index(table_name, index_name) AS (
  VALUES ('member', 'member_pkey'), ('member', 'member_user_created'),
    ('recorder_redemption_codes', 'recorder_redemption_codes_pkey'),
    ('recorder_redemption_codes', 'recorder_redemption_codes_redemption_code_key'),
    ('recorder_redemption_codes', 'recorder_redemption_codes_grant_id_key')
), redemption_grantees AS (
  SELECT g.grantee FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) g
  WHERE c.oid = 'public.recorder_redemption_codes'::regclass
  UNION ALL
  SELECT g.grantee FROM pg_attribute a CROSS JOIN LATERAL aclexplode(a.attacl) g
  WHERE a.attrelid = 'public.recorder_redemption_codes'::regclass AND a.attnum > 0 AND NOT a.attisdropped
)
SELECT 'recorder_membership_indexes' AS check_name, NOT EXISTS (
  SELECT 1 FROM expected_index e
  WHERE NOT EXISTS (
    SELECT 1 FROM pg_class t
    JOIN pg_index ix ON ix.indrelid=t.oid AND ix.indisvalid
    JOIN pg_class i ON i.oid=ix.indexrelid AND i.relname=e.index_name
    WHERE t.relnamespace='public'::regnamespace AND t.relname=e.table_name
  )
) AS ok
UNION ALL
SELECT 'recorder_membership_api_permissions', bool_and(
  has_table_privilege(role_oid, 'public.member', 'SELECT')
  AND has_table_privilege(role_oid, 'public.member', 'INSERT')
  AND has_table_privilege(role_oid, 'public.recorder_redemption_codes', 'SELECT')
  AND has_column_privilege(role_oid, 'public.recorder_redemption_codes', 'grant_id', 'UPDATE')
  AND has_column_privilege(role_oid, 'public.recorder_redemption_codes', 'updated_at', 'UPDATE')
  AND NOT has_column_privilege(role_oid, 'public.recorder_redemption_codes', 'redemption_code', 'UPDATE')
  AND NOT has_table_privilege(role_oid, 'public.recorder_redemption_codes', 'INSERT, UPDATE, DELETE, TRUNCATE')
)
FROM (
  SELECT 'huahuo_api'::regrole::oid AS role_oid
  UNION ALL
  SELECT current_user::regrole::oid WHERE current_user = 'huahuo_normal'
) api_roles
UNION ALL
-- RDS can give a platform administrator inherited access independently of the release ACLs.
SELECT 'recorder_membership_private_codes', NOT EXISTS (
  SELECT 1 FROM redemption_grantees
  WHERE grantee IN (0, 'huahuo_admin'::regrole, 'huahuo_worker'::regrole, 'huahuo_scheduler'::regrole)
)
AND (
  current_user NOT IN ('huahuo_admin', 'huahuo_worker', 'huahuo_scheduler')
  OR NOT has_any_column_privilege('public.recorder_redemption_codes', 'SELECT, INSERT, UPDATE')
);
