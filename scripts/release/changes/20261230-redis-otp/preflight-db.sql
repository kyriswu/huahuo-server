SELECT 'otp_requests_ready' AS check_name,
  NOT EXISTS (SELECT 1 FROM public.otp_requests WHERE expires_at > statement_timestamp())
  AND NOT EXISTS (SELECT 1 FROM public.otp_requests OFFSET 10000) AS ok;
