-- Redis-only API and Admin must be live before retiring these transient counters.
LOCK TABLE public.auth_rate_limits, public.admin_login_limits IN SHARE ROW EXCLUSIVE MODE;
SET LOCAL row_security = off;
DO $guard$
BEGIN
  IF (SELECT count(*) FROM public.auth_rate_limits) + (SELECT count(*) FROM public.admin_login_limits) > 10000
     OR EXISTS (SELECT FROM public.auth_rate_limits WHERE key !~ '^(login|sms-ip|sms-day):[0-9a-f]{64}$')
     OR EXISTS (SELECT FROM public.admin_login_limits WHERE key !~ '^(ip|user):[0-9a-f]{64}$') THEN
    RAISE EXCEPTION 'UNEXPECTED_LOGIN_COUNTERS';
  END IF;
END;
$guard$;
DELETE FROM public.auth_rate_limits;
DELETE FROM public.admin_login_limits;
ALTER TABLE public.otp_requests DROP COLUMN attempts RESTRICT;
