SELECT 'removed_auth_rate_limits' AS check_name, to_regclass('public.auth_rate_limits') IS NULL AS ok
UNION ALL SELECT 'removed_admin_login_limits', to_regclass('public.admin_login_limits') IS NULL
UNION ALL SELECT 'removed_otp_attempts', NOT EXISTS (
  SELECT 1 FROM pg_attribute WHERE attrelid='public.otp_requests'::regclass AND attname='attempts' AND NOT attisdropped
)
UNION ALL SELECT 'otp_cooldown_index', EXISTS (
  SELECT 1 FROM pg_index WHERE indrelid='public.otp_requests'::regclass
    AND indexrelid='public.otp_requests_subject_created_idx'::regclass AND indisvalid
)
UNION ALL SELECT 'no_business_foreign_keys', NOT EXISTS (
  SELECT 1 FROM pg_constraint WHERE connamespace='public'::regnamespace AND contype='f'
);
