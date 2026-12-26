SELECT 'chat_asset_source' AS check_name, EXISTS (
  SELECT 1 FROM pg_attribute
  WHERE attrelid='public.content_assets'::regclass AND attname='source_id'
    AND NOT attisdropped AND atttypid='text'::regtype AND NOT attnotnull
    AND has_column_privilege('huahuo_api',attrelid,attnum,'SELECT')
    AND has_column_privilege('huahuo_api',attrelid,attnum,'INSERT')
) AS ok;
