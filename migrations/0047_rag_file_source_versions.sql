ALTER TABLE public.rag_ingestion_versions
  ADD COLUMN source_key text,
  ADD COLUMN source_version bigint;

-- Older URL-only jobs may have a downloaded object key and use the version ID
-- as a synthetic parser source ID. Require distinct Resource evidence.
WITH identified AS (
  SELECT id, user_id, workspace_id, created_at, status,
    CASE WHEN source_object_key IS NOT NULL AND (processing_snapshot #>> '{parser,sourceResourceId}')
      ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      AND lower(processing_snapshot #>> '{parser,sourceResourceId}') <> id::text
      THEN 'resource:' || lower(processing_snapshot #>> '{parser,sourceResourceId}')
      ELSE 'url:' || encode(sha256(convert_to(source_url, 'UTF8')), 'hex')
    END AS source_key
  FROM public.rag_ingestion_versions
), numbered AS (
  SELECT *, row_number() OVER (PARTITION BY user_id, workspace_id, source_key ORDER BY created_at, id) AS source_version
  FROM identified
), history AS (
  SELECT *, max(source_version) FILTER (WHERE status = 'SUCCEEDED')
    OVER (PARTITION BY user_id, workspace_id, source_key) AS last_published
  FROM numbered
)
UPDATE public.rag_ingestion_versions v
SET source_key = history.source_key, source_version = history.source_version,
  active = v.active AND v.deleted_at IS NULL AND history.source_version >= coalesce(history.last_published, 0),
  cleanup_status = CASE WHEN v.active AND (v.deleted_at IS NOT NULL OR history.source_version < history.last_published)
    THEN 'pending' ELSE v.cleanup_status END
FROM history WHERE v.id = history.id;

ALTER TABLE public.rag_ingestion_versions
  ALTER COLUMN source_key SET NOT NULL,
  ALTER COLUMN source_version SET NOT NULL,
  ADD CONSTRAINT rag_ingestion_source_version_positive CHECK (source_version > 0),
  ADD CONSTRAINT rag_ingestion_source_version_key UNIQUE (user_id, workspace_id, source_key, source_version),
  DROP CONSTRAINT rag_ingestion_versions_user_id_idempotency_key_key,
  ADD CONSTRAINT rag_ingestion_workspace_idempotency_key UNIQUE (user_id, workspace_id, idempotency_key);

CREATE UNIQUE INDEX rag_ingestion_one_published_source
  ON public.rag_ingestion_versions (user_id, workspace_id, source_key)
  WHERE active AND status = 'SUCCEEDED' AND deleted_at IS NULL;

CREATE INDEX rag_ingestion_resource_parse_run_lookup
  ON public.rag_ingestion_versions (user_id, source_key, (processing_snapshot #>> '{parser,parseRunId}'))
  WHERE source_key LIKE 'resource:%';
