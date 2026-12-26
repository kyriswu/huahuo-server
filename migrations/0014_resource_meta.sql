-- Existing files have unknown metadata and older writers may omit the column.
ALTER TABLE public.resources
  ADD COLUMN meta jsonb NOT NULL DEFAULT '{}'::jsonb
  CONSTRAINT resources_meta_object CHECK (jsonb_typeof(meta) = 'object');

-- The paginated asset index excludes deleted recordings; the device inventory includes them.
CREATE INDEX content_assets_recorder_device ON public.content_assets
  (user_id, split_part(source_id, '.', 1))
  WHERE source_kind = 'recorder_card';
