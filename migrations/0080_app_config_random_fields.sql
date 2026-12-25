-- Publish the candidate pools with the snapshot. Existing snapshots and old readers stay valid.
-- Nullable metadata only, no backfill. Existing table grants cover the new column.
ALTER TABLE public.app_configs ADD COLUMN random_fields jsonb;
