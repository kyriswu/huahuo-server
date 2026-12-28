-- Old Admin instances can finish inserts during rollout. The generated legacy
-- columns become NULL when the verified object takes over.
ALTER TABLE public.default_content_asset_files
  ALTER COLUMN file_bytes DROP NOT NULL,
  ADD COLUMN oss_bucket text,
  ADD COLUMN oss_key text UNIQUE,
  ADD COLUMN oss_size_bytes integer,
  ADD COLUMN oss_sha256 text,
  ADD CONSTRAINT default_original_location CHECK (
    (file_bytes IS NOT NULL AND oss_bucket IS NULL AND oss_key IS NULL
      AND oss_size_bytes IS NULL AND oss_sha256 IS NULL)
    OR (file_bytes IS NULL AND oss_bucket IS NOT NULL AND oss_bucket <> ''
      AND oss_size_bytes IS NOT NULL AND oss_size_bytes BETWEEN 1 AND 8388608
      AND oss_sha256 IS NOT NULL AND oss_sha256 ~ '^[0-9a-f]{64}$'
      AND oss_key IS NOT NULL AND oss_key='default-assets/' || id::text || '/' || oss_sha256)
  );

-- The per-user unique key stays a logical handle. Only the shared row owns the object.
ALTER TABLE public.resources DROP CONSTRAINT resources_default_asset_file_check,
  ADD CONSTRAINT resources_default_asset_file_check
  CHECK ((storage_driver IN ('postgres','shared-oss')) = (default_asset_file_id IS NOT NULL)) NOT VALID;
ALTER TABLE public.resources VALIDATE CONSTRAINT resources_default_asset_file_check;
