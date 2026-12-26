SELECT 'positioning_twin_schema' AS check_name, EXISTS (
  SELECT 1 FROM pg_constraint WHERE conrelid='public.basic_positioning_analyses'::regclass
    AND conname='positioning_legacy_result_complete'
) AND EXISTS (
  SELECT 1 FROM pg_constraint WHERE conrelid='public.user_digital_twins'::regclass
    AND conname='twin_basic_positioning_complete' AND convalidated
) AND EXISTS (
  SELECT 1 FROM pg_index WHERE indrelid='public.user_digital_twins'::regclass AND indisprimary AND indisvalid
) AS ok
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
