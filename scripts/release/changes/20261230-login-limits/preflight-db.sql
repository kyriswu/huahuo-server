SELECT 'bounded_login_counters' AS check_name,
  (SELECT count(*) FROM public.auth_rate_limits) + (SELECT count(*) FROM public.admin_login_limits) <= 10000 AS ok
UNION ALL SELECT 'auth_counter_keys', NOT EXISTS (
  SELECT FROM public.auth_rate_limits WHERE key !~ '^(login|sms-ip|sms-day):[0-9a-f]{64}$'
)
UNION ALL SELECT 'admin_counter_keys', NOT EXISTS (
  SELECT FROM public.admin_login_limits WHERE key !~ '^(ip|user):[0-9a-f]{64}$'
);
