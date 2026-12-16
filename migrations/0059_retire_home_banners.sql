LOCK TABLE public."home_banners" IN ACCESS EXCLUSIVE MODE;
SET LOCAL row_security = off;
DO $guard$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'DROP_TABLE_REQUIRES_READ_COMMITTED';
  END IF;
  IF EXISTS (SELECT 1 FROM public."home_banners") THEN
    RAISE EXCEPTION 'DROP_TABLE_NOT_EMPTY';
  END IF;
END;
$guard$;
DROP TABLE public."home_banners" RESTRICT;
