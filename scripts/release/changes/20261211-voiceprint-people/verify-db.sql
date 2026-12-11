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
SELECT 'no_physical_foreign_keys', NOT EXISTS (
  SELECT 1 FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace)
