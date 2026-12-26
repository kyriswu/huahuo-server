SELECT 'positioning_answers_only' AS check_name,
  NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='public.basic_positioning_analyses'::regclass
    AND attname IN ('result','is_active') AND NOT attisdropped)
  AND to_regclass('public.basic_positioning_one_active') IS NULL
  AND (SELECT count(*)=3 FROM pg_attribute WHERE attrelid='public.basic_positioning_analyses'::regclass
    AND attname IN ('answers_snapshot','task_id','completed_at') AND NOT attisdropped)
  AND has_column_privilege('huahuo_worker','public.basic_positioning_analyses','completed_at','UPDATE')
  AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE connamespace='public'::regnamespace AND contype='f') AS ok
UNION ALL
SELECT 'positioning_current_report',
  EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.user_digital_twins'::regclass
    AND conname='twin_basic_positioning_markdown_required' AND convalidated)
UNION ALL
SELECT 'positioning_twin_permissions',
  has_column_privilege('huahuo_worker','public.user_digital_twins','basic_positioning_version','SELECT')
  AND has_column_privilege('huahuo_worker','public.user_digital_twins','basic_positioning_profile','INSERT')
  AND has_column_privilege('huahuo_worker','public.user_digital_twins','basic_positioning_markdown','UPDATE')
  AND has_column_privilege('huahuo_api','public.user_digital_twins','basic_positioning_profile','SELECT')
  AND has_column_privilege('huahuo_api','public.user_digital_twins','deep_positioning_markdown','INSERT')
  AND CASE WHEN current_user='huahuo_normal' THEN
    NOT has_table_privilege(current_user,'public.user_digital_twins','INSERT')
    AND has_column_privilege(current_user,'public.user_digital_twins','deep_positioning_markdown','INSERT') AND
    has_column_privilege(current_user,'public.user_digital_twins','basic_positioning_profile','UPDATE')
    AND has_column_privilege(current_user,'public.user_digital_twins','basic_positioning_profile','INSERT')
    AND has_column_privilege(current_user,'public.user_digital_twins','basic_positioning_profile','SELECT')
  ELSE true END;
