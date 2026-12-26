-- Limit the dedicated Admin role to listing and registering codes.
GRANT SELECT (redemption_code, grant_days, grant_id, created_at) ON public.redemption_codes TO huahuo_admin;
GRANT INSERT (redemption_code, grant_days) ON public.redemption_codes TO huahuo_admin;

CREATE INDEX redemption_codes_created_code ON public.redemption_codes (created_at DESC, redemption_code DESC);
