SELECT 'session_replaced_by_login_column' AS check_name, EXISTS (
    SELECT 1 FROM pg_attribute a
    JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
    WHERE a.attrelid = 'public.user_sessions'::regclass AND a.attname = 'replaced_by_login'
      AND NOT a.attisdropped AND a.atttypid = 'boolean'::regtype AND a.attnotnull
      AND pg_get_expr(d.adbin, d.adrelid) = 'false'
) AS ok
UNION ALL
SELECT 'session_lookup_indexes', count(*) = 2
FROM pg_index
WHERE indrelid = 'public.user_sessions'::regclass AND indisready AND indisvalid
  AND indexrelid IN ('public.user_sessions_active_user_idx'::regclass, 'public.user_sessions_access_hash_key'::regclass)
UNION ALL
SELECT 'session_replaced_by_login_permissions', bool_and(
    has_column_privilege('huahuo_api', 'public.user_sessions', 'replaced_by_login', privilege)
    AND (current_user <> 'huahuo_normal' OR has_column_privilege(current_user, 'public.user_sessions', 'replaced_by_login', privilege))
)
FROM (VALUES ('SELECT'), ('UPDATE')) AS required(privilege);
