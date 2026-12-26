SELECT 'recorder_source_index' AS check_name, EXISTS (
  SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('public.content_assets_recorder_source')
    AND indrelid = 'public.content_assets'::regclass AND indisvalid AND indisready AND indisunique
) AS ok
UNION ALL
SELECT 'recording_detail_columns', bool_and(EXISTS (
  SELECT 1 FROM pg_attribute a
  WHERE a.attrelid = to_regclass('public.' || fields.tbl)
    AND a.attname = fields.col AND a.attnum > 0 AND NOT a.attisdropped
    AND (current_user NOT IN ('huahuo_api', 'huahuo_normal')
         OR has_column_privilege(current_user, a.attrelid, a.attnum, 'SELECT'))
))
FROM (VALUES
  ('content_assets', 'content_asset_id'), ('content_assets', 'etag'),
  ('content_asset_audio_transcripts', 'transcript'), ('content_asset_audio_transcripts', 'content_revision'),
  ('funasr_jobs', 'transcript'), ('funasr_transcript_edits', 'segment_index'),
  ('funasr_transcript_edits', 'text'), ('funasr_transcript_edits', 'revision')
) AS fields(tbl, col);
