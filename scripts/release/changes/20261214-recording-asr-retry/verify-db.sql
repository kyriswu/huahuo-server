SELECT 'recording_retry_allocation_access' AS check_name,
  has_column_privilege('huahuo_api','public.funasr_allocations','id','SELECT')
  AND has_column_privilege('huahuo_api','public.funasr_allocations','provider','SELECT')
  AND has_column_privilege('huahuo_api','public.funasr_allocations','state','SELECT')
  AND NOT has_column_privilege('huahuo_api','public.funasr_allocations','state','UPDATE') AS ok
UNION ALL
SELECT 'recording_retry_allocation_index', EXISTS (
  SELECT 1 FROM pg_index
  WHERE indrelid='public.funasr_allocations'::regclass AND indisprimary AND indisvalid
)
UNION ALL
SELECT 'business_schema_no_foreign_keys', NOT EXISTS (
  SELECT 1 FROM pg_constraint WHERE connamespace='public'::regnamespace AND contype='f'
);
