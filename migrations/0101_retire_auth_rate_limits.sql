LOCK TABLE public."auth_rate_limits" IN ACCESS EXCLUSIVE MODE;
SET LOCAL row_security = off;
DO $guard$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'DROP_TABLE_REQUIRES_READ_COMMITTED';
  END IF;
  IF EXISTS (SELECT 1 FROM public."auth_rate_limits") THEN
    RAISE EXCEPTION 'DROP_TABLE_NOT_EMPTY';
  END IF;
END;
$guard$;
DROP TABLE public."auth_rate_limits" RESTRICT;
