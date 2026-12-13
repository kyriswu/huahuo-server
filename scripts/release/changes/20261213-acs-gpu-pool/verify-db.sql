SELECT 'funasr_pool_indexes' AS check_name, count(*)=5 AS ok
FROM pg_index WHERE indisvalid AND indisready AND indexrelid IN (
  'public.funasr_allocations_active'::regclass,
  'public.funasr_allocations_acs_live'::regclass,
  'public.funasr_allocations_gpu_retry'::regclass,
  'public.funasr_jobs_gpu_waiting'::regclass,
  'public.funasr_jobs_gpu_short_waiting'::regclass
)
UNION ALL
SELECT 'funasr_fixed_singleton', EXISTS (
  SELECT 1 FROM pg_index WHERE indexrelid='public.funasr_allocations_active'::regclass
    AND indisunique AND pg_get_expr(indpred, indrelid) LIKE '%fixed%'
)
UNION ALL
SELECT 'funasr_worker_permissions', CASE WHEN current_user='huahuo_worker' THEN
  has_column_privilege(current_user,'public.funasr_jobs','gpu_waiting_at','UPDATE')
  AND has_column_privilege(current_user,'public.funasr_allocations','gpu_slots','UPDATE')
  ELSE true END
UNION ALL
SELECT 'no_business_foreign_keys', NOT EXISTS (
  SELECT 1 FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace
);
