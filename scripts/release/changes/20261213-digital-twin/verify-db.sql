SELECT 'twin_user_key' AS check_name, count(*) = 1 AS ok
FROM pg_index WHERE indrelid='public.user_digital_twins'::regclass AND indisvalid AND indisprimary
UNION ALL
-- Test ACK's ordinary runtime login receives the same column grants as the isolated API role.
SELECT 'twin_permissions', CASE WHEN current_user IN ('huahuo_api','huahuo_normal') THEN
  has_table_privilege(current_user,'public.user_digital_twins','SELECT')
  AND has_table_privilege(current_user,'public.user_digital_twins','INSERT')
  AND has_column_privilege(current_user,'public.user_digital_twins','deep_positioning_markdown','UPDATE')
  AND has_column_privilege(current_user,'public.user_digital_twins','language_style_markdown','UPDATE')
  AND NOT has_column_privilege(current_user,'public.user_digital_twins','user_id','UPDATE')
  WHEN current_user='huahuo_migrator' THEN has_table_privilege(current_user,'public.user_digital_twins','SELECT')
  ELSE NOT has_any_column_privilege(current_user,'public.user_digital_twins','SELECT,INSERT,UPDATE') END
UNION ALL
SELECT 'no_business_foreign_keys', NOT EXISTS (
  SELECT 1 FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace
);
