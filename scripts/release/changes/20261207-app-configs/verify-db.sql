WITH expected_grants(grantee, privilege_type) AS (
  VALUES ('huahuo_api'::regrole::oid, 'SELECT'),
         ('huahuo_admin'::regrole::oid, 'SELECT'),
         ('huahuo_admin'::regrole::oid, 'INSERT'),
         ('huahuo_admin'::regrole::oid, 'UPDATE')
), declared_grants AS (
  SELECT g.* FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) g
  WHERE c.oid = 'public.app_configs'::regclass
    AND g.grantee IN (0, 'huahuo_api'::regrole, 'huahuo_admin'::regrole,
                      'huahuo_worker'::regrole, 'huahuo_scheduler'::regrole)
)
SELECT 'app_config_key_lookup' AS check_name, EXISTS (
  SELECT 1 FROM pg_index i JOIN pg_attribute a
    ON a.attrelid = i.indrelid AND a.attnum = i.indkey[0]
  WHERE i.indrelid = 'public.app_configs'::regclass AND i.indisprimary
    AND i.indisvalid AND i.indisready AND i.indnkeyatts = 1 AND a.attname = 'key'
) AS ok
UNION ALL
SELECT 'app_config_columns', count(*) = 4 FROM pg_attribute
WHERE attrelid = 'public.app_configs'::regclass AND NOT attisdropped AND attnotnull
  AND (attname, atttypid) IN (('value','jsonb'::regtype), ('revision','integer'::regtype),
                              ('updated_at','timestamptz'::regtype), ('published','boolean'::regtype))
UNION ALL
SELECT 'app_config_label', EXISTS (SELECT 1 FROM pg_attribute
  WHERE attrelid = 'public.app_configs'::regclass AND attname = 'label'
    AND atttypid = 'text'::regtype AND NOT attnotnull AND NOT attisdropped)
UNION ALL
-- On RDS a grant recipient can also hold independently managed platform roles.
SELECT 'app_config_declared_grants', NOT EXISTS (
  SELECT 1 FROM expected_grants e FULL JOIN declared_grants g USING (grantee, privilege_type)
  WHERE e.grantee IS NULL OR g.grantee IS NULL OR g.is_grantable
    OR g.grantor <> 'huahuo_migrator'::regrole
)
UNION ALL
SELECT 'app_config_runtime_permissions', CASE
  WHEN current_user = 'huahuo_migrator' THEN true
  WHEN current_user IN ('huahuo_normal','huahuo_api','huahuo_admin','huahuo_worker','huahuo_scheduler')
    THEN bool_and(has_table_privilege(current_user, 'public.app_configs', perm) =
        CASE WHEN current_user IN ('huahuo_normal','huahuo_admin') THEN perm IN ('SELECT','INSERT','UPDATE')
             WHEN current_user = 'huahuo_api' THEN perm = 'SELECT'
             ELSE false END)
  ELSE false END
FROM (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) permissions(perm);
