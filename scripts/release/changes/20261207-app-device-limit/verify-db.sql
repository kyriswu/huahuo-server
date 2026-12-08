SELECT 'active_app_session_lookup' AS check_name, EXISTS (
  SELECT 1 FROM pg_index
  WHERE indrelid = 'public.user_sessions'::regclass
    AND indexrelid = 'public.user_sessions_active_user_idx'::regclass
    AND indisready AND indisvalid
) AS ok
UNION ALL
SELECT 'app_session_permissions', bool_and(
  has_table_privilege('huahuo_api', 'public.user_sessions', privilege)
  AND (current_user <> 'huahuo_normal' OR has_table_privilege(current_user, 'public.user_sessions', privilege))
)
FROM (VALUES ('SELECT'), ('INSERT'), ('UPDATE')) AS required(privilege);
