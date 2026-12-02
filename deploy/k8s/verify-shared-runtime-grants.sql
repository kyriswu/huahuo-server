-- ACK uses the ordinary shared runtime login; local isolated tests use logical roles.
SELECT 'shared_runtime_notification_release_permissions', NOT EXISTS (
  SELECT FROM (VALUES
    ('recorder_bindings'), ('funasr_jobs'), ('funasr_allocations'),
    ('funasr_transcript_edits'), ('content_asset_audio_transcripts'),
    ('home_banners'), ('ai_template_runs')
  ) AS t(name)
  CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE')) AS p(privilege)
  WHERE NOT has_table_privilege('huahuo_normal', 'public.' || t.name, p.privilege)
    OR has_table_privilege('huahuo_normal', 'public.' || t.name, 'DELETE, TRUNCATE')
)
UNION ALL
SELECT 'shared_runtime_resource_metadata_permissions',
  has_column_privilege('huahuo_normal', 'public.resources', 'meta', 'SELECT') AND
  has_column_privilege('huahuo_normal', 'public.resources', 'meta', 'INSERT');
