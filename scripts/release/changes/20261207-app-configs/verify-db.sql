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
SELECT 'app_config_role_permissions', bool_and(
  has_table_privilege(role_name, 'public.app_configs', perm) =
    ((role_name = 'huahuo_api' AND perm = 'SELECT') OR
     (role_name = 'huahuo_admin' AND perm IN ('SELECT','INSERT','UPDATE')))
)
FROM (VALUES ('huahuo_api'), ('huahuo_admin'), ('huahuo_worker'), ('huahuo_scheduler')) roles(role_name)
CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) permissions(perm)
UNION ALL
SELECT 'app_config_shared_runtime_permissions', current_user <> 'huahuo_normal' OR bool_and(
  has_table_privilege(current_user, 'public.app_configs', perm) = (perm IN ('SELECT','INSERT','UPDATE'))
)
FROM (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) permissions(perm);
