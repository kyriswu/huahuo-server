SELECT 'funasr_gpu_recovered_at' AS check_name, EXISTS (
  SELECT 1 FROM pg_attribute WHERE attrelid='public.funasr_jobs'::regclass
    AND attname='gpu_recovered_at' AND atttypid='timestamptz'::regtype AND NOT attnotnull AND NOT attisdropped
) AS ok
UNION ALL
SELECT 'funasr_gpu_recovery_roles',
  has_column_privilege('huahuo_api','public.funasr_jobs','gpu_recovered_at','SELECT')
  AND has_column_privilege('huahuo_worker','public.funasr_jobs','gpu_recovered_at','SELECT')
  AND has_column_privilege('huahuo_worker','public.funasr_jobs','gpu_recovered_at','UPDATE');
