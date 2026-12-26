WITH runtime_role AS (
  SELECT to_regrole('huahuo_normal') AS shared_role
)
SELECT 'image_interpretation_permissions' AS check_name,
       has_table_privilege(COALESCE(shared_role, 'huahuo_api'::regrole), 'public.content_jobs', 'INSERT')
       AND has_column_privilege(COALESCE(shared_role, 'huahuo_worker'::regrole), 'public.content_jobs', 'outcome', 'UPDATE')
       AND has_table_privilege(COALESCE(shared_role, 'huahuo_worker'::regrole), 'public.resources', 'SELECT')
       AND has_column_privilege(COALESCE(shared_role, 'huahuo_worker'::regrole), 'public.content_assets', 'initial_outline_pending', 'SELECT')
       AND (shared_role IS NULL OR (
         SELECT bool_and(has_column_privilege(shared_role, 'public.user_sessions', session_column, 'SELECT'))
         FROM unnest(ARRAY['id','user_id','revoked_at','expires_at','access_expires_at']) AS session_columns(session_column)
       )) AS ok
FROM runtime_role;
