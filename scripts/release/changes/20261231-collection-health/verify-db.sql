SELECT 'call_price_columns' AS check_name,
  (SELECT count(*)=2 FROM pg_attribute WHERE attrelid IN
    ('public.provider_calls'::regclass, 'public.provider_call_rates'::regclass)
    AND attname='unit_price' AND format_type(atttypid,atttypmod)='numeric(12,6)' AND NOT attisdropped)
  AND EXISTS (SELECT FROM pg_attribute WHERE attrelid='public.provider_calls'::regclass
    AND attname='price_basis' AND atttypid='text'::regtype AND NOT attnotnull AND NOT attisdropped)
  AND EXISTS (SELECT FROM pg_attribute WHERE attrelid='public.provider_calls'::regclass
    AND attname='started_at' AND atttypid='timestamptz'::regtype AND attnotnull AND NOT attisdropped) AS ok
UNION ALL SELECT 'call_dataxapi_checks',
  (SELECT count(*)=2 FROM pg_constraint WHERE conrelid='public.provider_calls'::regclass
     AND conname IN ('provider_calls_provider_check','provider_calls_path_check')
     AND contype='c' AND convalidated AND pg_get_constraintdef(oid) LIKE '%dataxapi%')
UNION ALL SELECT 'call_identity_and_indexes',
  (SELECT count(*)=2 FROM pg_index WHERE indrelid IN
    ('public.provider_calls'::regclass,'public.provider_call_rates'::regclass)
    AND indisprimary AND indisvalid AND indisready)
  AND (SELECT count(*)=4 FROM pg_index WHERE indrelid='public.provider_calls'::regclass
    AND indisvalid AND indisready AND indexrelid IN (
      'public.provider_calls_time_idx'::regclass,'public.provider_calls_path_time_idx'::regclass,
      'public.provider_calls_topic_time_idx'::regclass,'public.provider_calls_article_idx'::regclass))
UNION ALL SELECT 'call_worker_access',
  has_table_privilege('huahuo_worker','public.provider_call_rates','SELECT')
  AND has_table_privilege('huahuo_worker','public.provider_calls','INSERT')
  AND has_table_privilege('huahuo_worker','public.provider_calls','DELETE')
  AND has_column_privilege('huahuo_worker','public.provider_calls','started_at','SELECT')
  AND has_column_privilege('huahuo_worker','public.provider_calls','billing','UPDATE')
  AND NOT has_column_privilege('huahuo_worker','public.provider_calls','unit_price','UPDATE')
  AND NOT has_column_privilege('huahuo_worker','public.provider_call_rates','unit_price','UPDATE')
UNION ALL SELECT 'call_admin_access',
  has_table_privilege('huahuo_admin','public.provider_calls','SELECT')
  -- On test RDS the platform admin inherits the migration role. Never allow
  -- a direct DELETE grant to Admin, or an effective one for an Admin login.
  AND NOT EXISTS (
    SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) g
    WHERE c.oid='public.provider_calls'::regclass
      AND g.grantee IN (0,'huahuo_admin'::regrole) AND g.privilege_type='DELETE')
  AND (NOT has_table_privilege('huahuo_admin','public.provider_calls','DELETE')
       OR (current_user IN ('huahuo_normal','huahuo_migrator')
           AND pg_has_role('huahuo_admin','huahuo_migrator','USAGE')))
  AND has_table_privilege('huahuo_admin','public.provider_call_rates','SELECT')
  AND has_table_privilege('huahuo_admin','public.provider_call_rates','INSERT')
  AND has_column_privilege('huahuo_admin','public.provider_call_rates','unit_price','UPDATE')
  AND has_column_privilege('huahuo_admin','public.provider_call_rates','revision','UPDATE')
UNION ALL SELECT 'call_shared_runtime_access',
  CASE WHEN current_user='huahuo_normal' THEN
    NOT pg_has_role('huahuo_migrator','USAGE') AND NOT pg_has_role('huahuo_admin','USAGE')
    AND has_table_privilege('public.provider_calls','SELECT')
    AND has_table_privilege('public.provider_calls','INSERT')
    AND has_table_privilege('public.provider_calls','DELETE')
    AND NOT has_table_privilege('public.provider_calls','TRUNCATE')
    AND (SELECT bool_and(has_column_privilege(attrelid,attnum,'UPDATE') =
             (attname IN ('http_status','vendor_code','elapsed_ms','outcome','billing')))
         FROM pg_attribute WHERE attrelid='public.provider_calls'::regclass AND attnum>0 AND NOT attisdropped)
    AND has_table_privilege('public.provider_call_rates','SELECT')
    AND has_table_privilege('public.provider_call_rates','INSERT')
    AND has_column_privilege('public.provider_call_rates','unit_price','UPDATE')
    AND has_column_privilege('public.provider_call_rates','revision','UPDATE')
    AND NOT has_table_privilege('public.provider_call_rates','DELETE,TRUNCATE')
  ELSE current_user IN ('huahuo_migrator','huahuo_admin','huahuo_api','huahuo_scheduler','huahuo_worker')
  END
UNION ALL SELECT 'call_role_isolation',
  NOT has_table_privilege('huahuo_api','public.provider_calls','SELECT')
  AND NOT has_table_privilege('huahuo_scheduler','public.provider_calls','SELECT')
  AND NOT EXISTS (SELECT FROM pg_constraint WHERE connamespace='public'::regnamespace AND contype='f');
