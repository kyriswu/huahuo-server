WITH expected_indexes(table_name, index_name) AS (
  VALUES ('funasr_jobs', 'funasr_jobs_allocation'),
         ('funasr_jobs', 'funasr_jobs_ack_pool_unfinished'),
         ('funasr_allocations', 'funasr_allocations_active'),
         ('funasr_allocations', 'funasr_allocations_releasing'),
         ('funasr_transcript_edits', 'funasr_transcript_edits_pkey'),
         ('content_asset_audio_transcripts', 'content_asset_audio_transcripts_pkey'),
         ('content_asset_audio_transcripts', 'content_asset_audio_transcripts_transcription_id_key')
), expected_roles(table_name, role_name, allow_access) AS (
  VALUES ('funasr_jobs', 'huahuo_api', true),
         ('funasr_jobs', 'huahuo_worker', true),
         ('funasr_jobs', 'huahuo_admin', false),
         ('funasr_jobs', 'huahuo_scheduler', false),
         ('funasr_allocations', 'huahuo_worker', true),
         ('funasr_allocations', 'huahuo_api', false),
         ('funasr_allocations', 'huahuo_admin', false),
         ('funasr_allocations', 'huahuo_scheduler', false),
         ('funasr_ack_node_pools', 'huahuo_worker', true),
         ('funasr_ack_node_pools', 'huahuo_api', false),
         ('funasr_ack_node_pools', 'huahuo_admin', false),
         ('funasr_ack_node_pools', 'huahuo_scheduler', false),
         ('funasr_transcript_edits', 'huahuo_api', true),
         ('funasr_transcript_edits', 'huahuo_worker', false),
         ('funasr_transcript_edits', 'huahuo_admin', false),
         ('funasr_transcript_edits', 'huahuo_scheduler', false),
         ('content_asset_audio_transcripts', 'huahuo_api', true),
         ('content_asset_audio_transcripts', 'huahuo_worker', true),
         ('content_asset_audio_transcripts', 'huahuo_admin', false),
         ('content_asset_audio_transcripts', 'huahuo_scheduler', false)
)
SELECT 'asr_tasks_account_scoped' AS check_name, EXISTS (
  SELECT 1 FROM pg_constraint
  WHERE conrelid='public.tasks'::regclass AND conname='tasks_check' AND convalidated
    AND pg_get_constraintdef(oid) LIKE '%''content-asset.transcribe''::text%'
) AS ok
UNION ALL
SELECT 'asr_lookup_indexes_ready', NOT EXISTS (
  SELECT 1 FROM expected_indexes e
  WHERE NOT EXISTS (
    SELECT 1 FROM pg_index i
    WHERE i.indrelid=to_regclass('public.' || e.table_name)
      AND i.indexrelid=to_regclass('public.' || e.index_name)
      AND i.indisvalid AND i.indisready
  )
)
UNION ALL
SELECT 'asr_runtime_table_permissions', NOT EXISTS (
  SELECT 1 FROM expected_roles e
  CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE')) AS p(permission)
  WHERE has_table_privilege(e.role_name, 'public.' || e.table_name, p.permission) IS DISTINCT FROM e.allow_access
    OR has_table_privilege(e.role_name, 'public.' || e.table_name, 'DELETE, TRUNCATE')
)
UNION ALL
SELECT 'asr_worker_can_enqueue_asset_tags',
  has_table_privilege('huahuo_worker', 'public.task_inputs', 'INSERT')
UNION ALL
SELECT 'asr_ack_pool_binding_available', EXISTS (
  SELECT 1 FROM pg_attribute WHERE attrelid='public.funasr_jobs'::regclass
    AND attname='ack_pool_key' AND atttypid='text'::regtype AND NOT attisdropped
)
UNION ALL
SELECT 'asr_ack_cpu_capacity_and_callback_snapshot', EXISTS (
  SELECT 1 FROM pg_attribute WHERE attrelid='public.funasr_ack_node_pools'::regclass
    AND attname='max_concurrency' AND atttypid='integer'::regtype AND NOT attnotnull AND NOT attisdropped
) AND EXISTS (
  SELECT 1 FROM pg_attribute WHERE attrelid='public.funasr_jobs'::regclass
    AND attname='callback_url' AND atttypid='text'::regtype AND NOT attnotnull AND NOT attisdropped
)
UNION ALL
SELECT 'admin_feishu_identity_available', EXISTS (
  SELECT 1 FROM pg_constraint WHERE conrelid='public.admin_users'::regclass
  AND conname='admin_users_feishu_subject_key' AND contype='u' AND convalidated
) AND EXISTS (
  SELECT 1 FROM pg_constraint WHERE conrelid='public.admin_users'::regclass
  AND conname='admin_users_feishu_identity_pair' AND convalidated
);
