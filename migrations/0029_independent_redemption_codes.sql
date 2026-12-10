-- Switch the empty issuance catalog before distributing the new cards.
-- ADD COLUMN NOT NULL has no default and stops the migration if a target has old rows.
-- The rename retains existing table and column privileges.
ALTER TABLE public.recorder_redemption_codes RENAME TO redemption_codes;

ALTER TABLE public.redemption_codes
  DROP CONSTRAINT recorder_redemption_codes_pkey,
  DROP CONSTRAINT recorder_redemption_codes_redemption_code_key,
  DROP CONSTRAINT recorder_redemption_codes_redemption_code_check,
  DROP COLUMN device_id,
  ADD CONSTRAINT redemption_codes_pkey PRIMARY KEY (redemption_code),
  ADD CONSTRAINT redemption_codes_format CHECK (redemption_code ~ '^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{12}$'),
  ADD COLUMN grant_days integer NOT NULL CHECK (grant_days > 0);

ALTER TABLE public.redemption_codes
  RENAME CONSTRAINT recorder_redemption_codes_grant_id_key TO redemption_codes_grant_id_key;
