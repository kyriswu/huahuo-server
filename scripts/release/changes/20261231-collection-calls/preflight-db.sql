SELECT 'new_call_tables_absent' AS check_name,
  to_regclass('public.provider_calls') IS NULL AND to_regclass('public.provider_call_rates') IS NULL AS ok
UNION ALL SELECT 'call_context_access',
  has_column_privilege('huahuo_worker','public.system_tags','id','SELECT')
  AND has_column_privilege('huahuo_worker','public.system_tags','name','SELECT')
  AND has_table_privilege('huahuo_admin','public.admin_audit_events','INSERT');
