SELECT 'voiceprint_people_indexes' AS check_name,
  to_regclass('public.voiceprint_people_pkey') IS NOT NULL
  AND to_regclass('public.voiceprint_people_one_self') IS NOT NULL
  AND to_regclass('public.voiceprint_active_person_model') IS NOT NULL AS ok
UNION ALL
SELECT 'voiceprint_worker_grants',
  has_table_privilege('huahuo_worker','public.voiceprint_templates','INSERT')
  AND has_column_privilege('huahuo_worker','public.voiceprint_templates','model_id','UPDATE')
  AND has_column_privilege('huahuo_worker','public.voiceprint_templates','cleanup_after','UPDATE')
  AND has_table_privilege('huahuo_worker','public.voiceprint_people','INSERT')
  AND has_column_privilege('huahuo_api','public.account_memberships','voiceprint_enabled','UPDATE')
UNION ALL
SELECT 'voiceprint_task_scope', EXISTS (
  SELECT 1 FROM pg_constraint WHERE conrelid='public.tasks'::regclass AND conname='tasks_check'
    AND pg_get_constraintdef(oid) LIKE '%voiceprint.enroll%')
UNION ALL
SELECT 'positioning_scope_and_indexes',
  to_regclass('public.basic_positioning_one_current') IS NOT NULL
  AND to_regclass('public.basic_positioning_one_active') IS NOT NULL
  AND to_regclass('public.basic_positioning_questionnaires') IS NULL
  AND to_regclass('public.basic_positioning_analyses_task_id_key') IS NOT NULL
  AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.tasks'::regclass
    AND conname='tasks_check' AND pg_get_constraintdef(oid) LIKE '%basic-positioning.analyze%')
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
