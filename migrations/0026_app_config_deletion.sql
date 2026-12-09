-- Retain each deleted key's revision so an old editor cannot overwrite a recreated value.
ALTER TABLE public.app_configs
  ADD COLUMN deleted_at timestamptz,
  ADD CONSTRAINT app_configs_deleted_state_check CHECK (
    deleted_at IS NULL OR (NOT published AND label IS NULL AND value = 'null'::jsonb)
  );
