-- Run using the authorized test database administrator, once the dedicated
-- login was created in that test database account. No password is in this file.
-- psql -v expected_database=<verified-test-database> -f diagnostics-reader-grants.sql
\set ON_ERROR_STOP on
\if :{?expected_database}
\else
  \echo 'expected_database is required'
  \quit 3
\endif
SELECT current_database() = :'expected_database' AS correct_database \gset
\if :correct_database
\else
  \echo 'Unexpected database'
  \quit 3
\endif

BEGIN;
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='huahuo_diagnostics_test_reader'
      AND rolcanlogin AND NOT (rolsuper OR rolcreatedb OR rolcreaterole OR rolreplication OR rolbypassrls)
      AND NOT EXISTS(SELECT 1 FROM pg_auth_members WHERE member=pg_roles.oid)) THEN
    RAISE EXCEPTION 'Provision a dedicated login with no memberships before granting reads';
  END IF;
END $$;
SELECT format('GRANT CONNECT ON DATABASE %I TO huahuo_diagnostics_test_reader',current_database()) \gexec
GRANT USAGE ON SCHEMA public TO huahuo_diagnostics_test_reader;
GRANT SELECT (log_id, user_id, log_date, resource_id, storage_bucket, object_version, size_bytes, expires_at)
  ON public.client_logs TO huahuo_diagnostics_test_reader;
GRANT SELECT (resource_id, user_id, status, size_bytes, created_at, object_version)
  ON public.resources TO huahuo_diagnostics_test_reader;
GRANT SELECT (content_asset_id, user_id, state, asset_kind, created_at)
  ON public.content_assets TO huahuo_diagnostics_test_reader;
GRANT SELECT (content_asset_id, resource_id, usage)
  ON public.content_asset_resource_refs TO huahuo_diagnostics_test_reader;
GRANT SELECT (content_asset_id, part, file_document_id, pending_file_document_id)
  ON public.content_asset_parts TO huahuo_diagnostics_test_reader;
GRANT SELECT (id, user_id, kind, state, error_code, trace_id, created_at, updated_at)
  ON public.tasks TO huahuo_diagnostics_test_reader;
GRANT SELECT (task_id, asset_id, resource_id, gpu_accepted_at)
  ON public.funasr_jobs TO huahuo_diagnostics_test_reader;
GRANT SELECT (task_id, user_id, state, accepted_at, finished_at)
  ON public.asr_transcription_logs TO huahuo_diagnostics_test_reader;
GRANT SELECT (id, user_id, resource_id, object_version, task_id, char_count, created_at, updated_at)
  ON public.file_documents TO huahuo_diagnostics_test_reader;
GRANT SELECT (task_id, user_id)
  ON public.admin_document_asset_parse_files TO huahuo_diagnostics_test_reader;
GRANT SELECT (task_id, user_id)
  ON public.rag_ingestion_versions TO huahuo_diagnostics_test_reader;
-- Do not change the existing business logins or PUBLIC grants. Verification
-- fails if this login can write through a pre-existing grant.
DO $$
BEGIN
  IF has_schema_privilege('huahuo_diagnostics_test_reader','public','CREATE')
      OR has_database_privilege('huahuo_diagnostics_test_reader',current_database(),'CREATE')
      OR EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname='public' AND c.relkind IN ('r','p','v','m','f') AND
        (has_table_privilege('huahuo_diagnostics_test_reader',c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER,REFERENCES')
        OR has_any_column_privilege('huahuo_diagnostics_test_reader',c.oid,'INSERT,UPDATE,REFERENCES'))) THEN
    RAISE EXCEPTION 'Diagnostic login already has mutation privileges';
  END IF;
END $$;
COMMIT;
