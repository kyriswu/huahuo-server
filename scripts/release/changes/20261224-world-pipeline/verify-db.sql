-- All runtime roles execute this statement. Inspect grants without opening business rows.
SELECT 'world_ingest_schema' AS check_name, (
  SELECT count(*) = 4 FROM pg_index WHERE indisprimary AND indisvalid
    AND indrelid IN ('public.world_sources'::regclass, 'public.world_ingest_items'::regclass,
      'public.world_counters'::regclass, 'public.world_changes'::regclass)
) AND (
  SELECT count(*) = 5 FROM pg_index WHERE indisvalid AND indisready AND indexrelid IN (
    'public.world_sources_due'::regclass, 'public.world_ingest_ready'::regclass, 'public.world_ingest_source'::regclass,
    'public.world_ingest_items_platform_platform_item_id_key'::regclass, 'public.world_changes_article_id_event_kind_key'::regclass)
) AND EXISTS (
  SELECT 1 FROM pg_sequence WHERE seqrelid='public.world_ingest_items_article_id_seq'::regclass
    AND seqmax=4503599627370495 AND NOT seqcycle
) AS ok
UNION ALL
SELECT 'world_runtime_grants',
  has_column_privilege('huahuo_scheduler','public.collection_config','platforms','SELECT')
  AND has_column_privilege('huahuo_worker','public.system_tags','enabled','SELECT')
  AND has_table_privilege('huahuo_scheduler','public.world_sources','INSERT')
  AND has_column_privilege('huahuo_scheduler','public.world_ingest_items','due_at','SELECT')
  AND has_column_privilege('huahuo_scheduler','public.world_ingest_items','source_keys','SELECT')
  AND NOT has_column_privilege('huahuo_scheduler','public.world_ingest_items','pending_plan','SELECT')
  AND has_column_privilege('huahuo_worker','public.world_sources','scan_state','UPDATE')
  AND has_column_privilege('huahuo_worker','public.world_ingest_items','platform_item_id','INSERT')
  AND has_column_privilege('huahuo_worker','public.world_ingest_items','source_keys','INSERT')
  AND has_column_privilege('huahuo_worker','public.world_ingest_items','source_keys','UPDATE')
  AND NOT has_column_privilege('huahuo_worker','public.world_ingest_items','source_key','UPDATE')
  AND has_column_privilege('huahuo_worker','public.world_ingest_items','pending_plan','UPDATE')
  AND has_column_privilege('huahuo_worker','public.world_counters','last_value','UPDATE')
  AND has_table_privilege('huahuo_worker','public.world_changes','INSERT')
  AND NOT has_any_column_privilege('huahuo_worker','public.world_changes','UPDATE')
  AND NOT has_table_privilege('huahuo_worker','public.world_changes','DELETE')
  AND has_table_privilege('huahuo_api','public.world_changes','SELECT')
  AND NOT has_any_column_privilege('huahuo_api','public.world_changes','INSERT,UPDATE')
  AND NOT has_table_privilege('huahuo_api','public.world_changes','DELETE')
  AND NOT has_any_column_privilege('huahuo_api','public.world_ingest_items','SELECT,INSERT,UPDATE')
  -- On test the platform administrator inherits the migrator role. The app
  -- connects as huahuo_normal. Its separate migration verification runs as
  -- huahuo_migrator. Dedicated application logins still require effective denials.
  AND (NOT has_any_column_privilege('huahuo_admin','public.world_ingest_items','SELECT,INSERT,UPDATE')
       OR (current_user IN ('huahuo_normal','huahuo_migrator')
           AND pg_has_role('huahuo_admin','huahuo_migrator','USAGE')))
UNION ALL
SELECT 'world_no_admin_or_public_grants', NOT EXISTS (
  WITH objects AS (
    SELECT oid, relacl FROM pg_class
    WHERE relnamespace='public'::regnamespace AND relname IN (
      'world_sources','world_ingest_items','world_counters','world_changes','world_ingest_items_article_id_seq','world_provider_backoff')
  ), grants AS (
    SELECT g.grantee FROM objects CROSS JOIN LATERAL aclexplode(relacl) g
    UNION ALL
    SELECT g.grantee FROM objects o JOIN pg_attribute a ON a.attrelid=o.oid
      CROSS JOIN LATERAL aclexplode(a.attacl) g WHERE a.attnum>0 AND NOT a.attisdropped
  )
  SELECT 1 FROM grants WHERE grantee IN (0,'huahuo_admin'::regrole)
)
UNION ALL
SELECT 'world_shared_runtime_grants', CASE
  WHEN current_user='huahuo_normal' THEN
    NOT pg_has_role('huahuo_migrator','USAGE') AND NOT pg_has_role('huahuo_admin','USAGE')
    AND has_table_privilege('public.world_sources','SELECT')
    AND has_table_privilege('public.world_sources','INSERT')
    AND has_table_privilege('public.world_ingest_items','SELECT')
    AND has_table_privilege('public.world_counters','SELECT')
    AND has_table_privilege('public.world_changes','SELECT')
    AND has_table_privilege('public.world_changes','INSERT')
    AND NOT has_any_column_privilege('public.world_changes','UPDATE')
    AND NOT EXISTS (
      SELECT 1 FROM unnest(ARRAY['world_sources','world_ingest_items','world_counters','world_changes']) t
        WHERE has_table_privilege('public.'||t,'DELETE,TRUNCATE')
    )
    AND (SELECT bool_and(has_column_privilege('public.world_sources',col,'UPDATE'))
         FROM unnest(ARRAY['enabled','scan_state','next_run_at','lease_token','lease_until']) col)
    AND has_column_privilege('public.world_counters','last_value','UPDATE')
    AND (SELECT bool_and(
          has_column_privilege(attrelid,attnum,'INSERT') = (attname IN
            ('platform','platform_item_id','source_key','source_keys','source_url','first_seen_at','last_seen_at'))
          AND has_column_privilege(attrelid,attnum,'UPDATE') = (attname IN
            ('source_keys','last_seen_at','next_action','due_at','lease_token','lease_until',
             'attempts','last_error_code','input_hash','pending_plan','revoked_at','asr_required')))
         FROM pg_attribute WHERE attrelid='public.world_ingest_items'::regclass AND attnum>0 AND NOT attisdropped)
  ELSE current_user IN ('huahuo_migrator','huahuo_admin','huahuo_api','huahuo_scheduler','huahuo_worker')
END
UNION ALL
SELECT 'public_schema_no_foreign_keys', NOT EXISTS (
  SELECT 1 FROM pg_constraint WHERE connamespace='public'::regnamespace AND contype='f'
)
UNION ALL
SELECT 'world_audio_handoff' AS check_name, EXISTS (
  SELECT 1 FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
  WHERE a.attrelid='public.world_ingest_items'::regclass AND a.attname='asr_required'
    AND a.atttypid='boolean'::regtype AND a.attnotnull AND NOT a.attisdropped
    AND pg_get_expr(d.adbin,d.adrelid)='false') AS ok
UNION ALL
SELECT 'world_backoff_schema', count(*)=4 AND EXISTS (
  SELECT 1 FROM pg_index WHERE indrelid='public.world_provider_backoff'::regclass
    AND indisprimary AND indisvalid AND indisready)
FROM pg_attribute WHERE attrelid='public.world_provider_backoff'::regclass
  AND NOT attisdropped AND attnotnull AND (attname,atttypid) IN (
    ('route','text'::regtype),('failures','integer'::regtype),
    ('retry_at','timestamptz'::regtype),('failed_at','timestamptz'::regtype))
UNION ALL
SELECT 'world_pipeline_roles',
  has_column_privilege('huahuo_scheduler','public.world_ingest_items','platform','SELECT')
  AND has_column_privilege('huahuo_scheduler','public.world_ingest_items','asr_required','SELECT')
  AND has_column_privilege('huahuo_worker','public.world_ingest_items','asr_required','UPDATE')
  AND has_table_privilege('huahuo_scheduler','public.world_provider_backoff','SELECT')
  AND NOT has_table_privilege('huahuo_scheduler','public.world_provider_backoff','INSERT,UPDATE,DELETE')
  AND NOT has_any_column_privilege('huahuo_api','public.world_provider_backoff','SELECT,INSERT,UPDATE')
  AND NOT has_table_privilege('huahuo_api','public.world_provider_backoff','DELETE,TRUNCATE')
  AND (SELECT bool_and(has_table_privilege('huahuo_worker','public.world_provider_backoff',priv))
    FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) AS op(priv))
UNION ALL
SELECT 'world_pipeline_shared_login', current_user <> 'huahuo_normal' OR (
  NOT has_table_privilege('public.world_provider_backoff','TRUNCATE')
  AND has_column_privilege('public.world_ingest_items','asr_required','SELECT')
  AND has_column_privilege('public.world_ingest_items','asr_required','UPDATE')
  AND (SELECT bool_and(has_table_privilege('public.world_provider_backoff',priv))
    FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) AS op(priv)));
