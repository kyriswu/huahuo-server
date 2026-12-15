SELECT 'positioning_bridge' AS check_name, (SELECT count(*)=2 FROM pg_attribute WHERE attrelid='public.basic_positioning_analyses'::regclass AND attname IN ('result','is_active') AND NOT attisdropped) AS ok
UNION ALL
SELECT 'positioning_twin_schema', EXISTS (
  SELECT 1 FROM pg_attribute WHERE attrelid='public.basic_positioning_analyses'::regclass
    AND attname IN ('result','is_active') AND NOT attisdropped
) AND EXISTS (
  SELECT 1 FROM pg_constraint WHERE conrelid='public.user_digital_twins'::regclass
    AND conname='twin_basic_positioning_complete' AND convalidated
) AND EXISTS (
  SELECT 1 FROM pg_index WHERE indrelid='public.user_digital_twins'::regclass AND indisprimary AND indisvalid
)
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
