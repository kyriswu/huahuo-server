LOCK TABLE public."content_asset_tag_suggestions" IN ACCESS EXCLUSIVE MODE;
SET LOCAL row_security = off;
DO $guard$
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'DROP_TABLE_REQUIRES_READ_COMMITTED';
  END IF;
  IF EXISTS (SELECT 1 FROM public."content_asset_tag_suggestions") THEN
    RAISE EXCEPTION 'DROP_TABLE_NOT_EMPTY';
  END IF;
END;
$guard$;
DROP TABLE public."content_asset_tag_suggestions" RESTRICT;
