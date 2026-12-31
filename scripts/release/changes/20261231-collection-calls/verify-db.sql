SELECT 'call_price_columns' AS check_name,
  (SELECT count(*)=2 FROM pg_attribute WHERE attrelid IN
    ('public.provider_calls'::regclass, 'public.provider_call_rates'::regclass)
    AND attname='unit_price' AND format_type(atttypid,atttypmod)='numeric(12,6)' AND NOT attisdropped)
  AND EXISTS (SELECT FROM pg_attribute WHERE attrelid='public.provider_calls'::regclass
    AND attname='price_basis' AND atttypid='text'::regtype AND NOT attnotnull AND NOT attisdropped)
  AND EXISTS (SELECT FROM pg_attribute WHERE attrelid='public.provider_calls'::regclass
    AND attname='started_at' AND atttypid='timestamptz'::regtype AND attnotnull AND NOT attisdropped) AS ok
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
  AND NOT has_table_privilege('huahuo_admin','public.provider_calls','DELETE')
  AND has_table_privilege('huahuo_admin','public.provider_call_rates','SELECT')
  AND has_table_privilege('huahuo_admin','public.provider_call_rates','INSERT')
  AND has_column_privilege('huahuo_admin','public.provider_call_rates','unit_price','UPDATE')
  AND has_column_privilege('huahuo_admin','public.provider_call_rates','revision','UPDATE')
UNION ALL SELECT 'call_role_isolation',
  NOT has_table_privilege('huahuo_api','public.provider_calls','SELECT')
  AND NOT has_table_privilege('huahuo_scheduler','public.provider_calls','SELECT')
  AND NOT EXISTS (SELECT FROM pg_constraint WHERE connamespace='public'::regnamespace AND contype='f');
