SELECT 'removed_otp_requests' AS check_name, to_regclass('public.otp_requests') IS NULL AS ok
UNION ALL SELECT 'no_business_foreign_keys', NOT EXISTS (
  SELECT 1 FROM pg_constraint WHERE connamespace='public'::regnamespace AND contype='f'
);
