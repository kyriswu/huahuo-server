SELECT 'home_module_changes_trigger' AS check_name, EXISTS (
  SELECT 1 FROM pg_trigger
  WHERE tgrelid='public.app_configs'::regclass AND tgname='app_configs_home_module_changes'
    AND tgfoid=to_regprocedure('public.notify_home_module_change()') AND tgenabled='O'
    AND NOT tgisinternal
) AS ok
UNION ALL
SELECT 'api_can_read_app_configs', has_table_privilege('huahuo_api', 'public.app_configs', 'SELECT')
UNION ALL
SELECT 'no_business_foreign_keys', NOT EXISTS (
  SELECT 1 FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace
);
