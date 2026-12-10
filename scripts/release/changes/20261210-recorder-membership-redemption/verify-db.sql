WITH expected_index(table_name, index_name) AS (
  VALUES ('member', 'member_pkey'), ('member', 'member_user_created'),
    ('recorder_redemption_codes', 'recorder_redemption_codes_pkey'),
    ('recorder_redemption_codes', 'recorder_redemption_codes_redemption_code_key'),
    ('recorder_redemption_codes', 'recorder_redemption_codes_grant_id_key')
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
SELECT 'recorder_membership_api_permissions',
  has_table_privilege('huahuo_api', 'public.member', 'SELECT')
  AND has_table_privilege('huahuo_api', 'public.member', 'INSERT')
  AND has_table_privilege('huahuo_api', 'public.recorder_redemption_codes', 'SELECT')
  AND has_column_privilege('huahuo_api', 'public.recorder_redemption_codes', 'grant_id', 'UPDATE')
  AND has_column_privilege('huahuo_api', 'public.recorder_redemption_codes', 'updated_at', 'UPDATE')
  AND NOT has_column_privilege('huahuo_api', 'public.recorder_redemption_codes', 'redemption_code', 'UPDATE')
  AND NOT has_table_privilege('huahuo_api', 'public.recorder_redemption_codes', 'INSERT')
  AND NOT has_table_privilege('huahuo_api', 'public.recorder_redemption_codes', 'DELETE')
UNION ALL
SELECT 'recorder_membership_private_codes', NOT EXISTS (
  SELECT 1 FROM (VALUES ('huahuo_admin'), ('huahuo_worker'), ('huahuo_scheduler')) AS roles(role_name)
  WHERE has_table_privilege(role_name, 'public.recorder_redemption_codes', 'SELECT')
);
