-- Stop the old SMS and login endpoints first. Existing codes must have expired.
LOCK TABLE public.otp_requests IN ACCESS EXCLUSIVE MODE;
SET LOCAL row_security = off;
DO $guard$
BEGIN
  IF EXISTS (SELECT 1 FROM public.otp_requests WHERE expires_at > statement_timestamp())
     OR EXISTS (SELECT 1 FROM public.otp_requests OFFSET 10000) THEN
    RAISE EXCEPTION 'OTP_REQUESTS_NOT_READY_FOR_RETIREMENT';
  END IF;
END;
$guard$;
DELETE FROM public.otp_requests;
