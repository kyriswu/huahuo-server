SELECT 'positioning_scope_and_indexes' AS check_name,
  to_regclass('public.basic_positioning_one_current') IS NOT NULL
  AND to_regclass('public.basic_positioning_one_active') IS NOT NULL
  AND to_regclass('public.basic_positioning_analyses_task_id_key') IS NOT NULL
  AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.tasks'::regclass
    AND conname='tasks_check' AND pg_get_constraintdef(oid) LIKE '%basic-positioning.analyze%') AS ok
UNION ALL
SELECT 'positioning_grants',
  has_table_privilege('huahuo_api','public.basic_positioning_questionnaire_versions','SELECT')
  AND has_table_privilege('huahuo_api','public.basic_positioning_analyses','INSERT')
  AND has_column_privilege('huahuo_worker','public.basic_positioning_analyses','result','UPDATE')
  AND has_column_privilege('huahuo_worker','public.basic_positioning_analyses','is_active','UPDATE')
  AND has_column_privilege('huahuo_worker','public.user_sessions','access_expires_at','SELECT')
UNION ALL
SELECT 'no_physical_foreign_keys', NOT EXISTS (
  SELECT 1 FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace)
UNION ALL
SELECT 'removed_basic_positioning_questionnaires' AS check_name, to_regclass('public."basic_positioning_questionnaires"') IS NULL AS ok
UNION ALL
SELECT 'positioning_migrations', (SELECT max(version) FROM public.schema_migrations) = 35
