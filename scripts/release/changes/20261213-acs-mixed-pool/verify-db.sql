SELECT 'funasr_dispatch_indexes' AS check_name, count(*)=4 AS ok
FROM pg_index WHERE indisvalid AND indisready AND indexrelid IN (
  'public.funasr_jobs_gpu_waiting'::regclass,
  'public.funasr_jobs_gpu_short_waiting'::regclass,
  'public.funasr_allocations_acs_live'::regclass,
  'public.funasr_jobs_ack_pool_unfinished'::regclass
)
UNION ALL
SELECT 'funasr_worker_permissions', CASE WHEN current_user='huahuo_worker' THEN
  has_column_privilege(current_user,'public.funasr_jobs','ack_pool_key','UPDATE')
  AND has_column_privilege(current_user,'public.funasr_allocations','gpu_slots','UPDATE')
  ELSE true END
UNION ALL
SELECT 'no_business_foreign_keys', NOT EXISTS (
  SELECT 1 FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace
);
