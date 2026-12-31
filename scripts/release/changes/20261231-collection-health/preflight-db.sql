SELECT 'call_check_constraints' AS check_name,
  (SELECT count(*)=2 FROM pg_constraint WHERE conrelid='public.provider_calls'::regclass
    AND conname IN ('provider_calls_provider_check','provider_calls_path_check')
    AND contype='c' AND convalidated) AS ok
UNION ALL SELECT 'call_existing_routes',
  NOT EXISTS (SELECT FROM public.provider_calls
    WHERE provider NOT IN ('tikhub','justone') OR path !~ '^/api/[a-z0-9_/-]+$');
