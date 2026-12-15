-- All pre-0048 writers have drained. Account for their final activations.
-- The 0048 Worker is compatible with both states and publishes atomically.
LOCK TABLE public.basic_positioning_analyses IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.basic_positioning_analyses
  DROP CONSTRAINT basic_positioning_analyses_check,
  ADD CONSTRAINT positioning_legacy_result_complete
    CHECK (result IS NULL OR completed_at IS NOT NULL) NOT VALID;

INSERT INTO public.user_digital_twins
  (user_id, basic_positioning_source_analysis_id, basic_positioning_version,
   basic_positioning_result_schema_version, basic_positioning_updated_at,
   basic_positioning_markdown, basic_positioning_profile)
SELECT a.user_id, a.id, a.version, a.result_schema_version, a.completed_at,
       a.result->>'markdown', a.result - 'markdown'
FROM public.basic_positioning_analyses a JOIN public.users u ON u.id=a.user_id
LEFT JOIN public.user_digital_twins prior ON prior.user_id=a.user_id
WHERE a.is_active AND u.deleted_at IS NULL AND coalesce(prior.basic_positioning_version,0)<a.version
ON CONFLICT (user_id) DO UPDATE SET
  basic_positioning_source_analysis_id=EXCLUDED.basic_positioning_source_analysis_id,
  basic_positioning_version=EXCLUDED.basic_positioning_version,
  basic_positioning_result_schema_version=EXCLUDED.basic_positioning_result_schema_version,
  basic_positioning_updated_at=EXCLUDED.basic_positioning_updated_at,
  basic_positioning_markdown=EXCLUDED.basic_positioning_markdown,
  basic_positioning_profile=EXCLUDED.basic_positioning_profile
WHERE user_digital_twins.basic_positioning_version < EXCLUDED.basic_positioning_version;

-- Missing owners or lossy conversions must stop the whole transaction.
DO $verify$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.basic_positioning_analyses a
    LEFT JOIN public.user_digital_twins t ON t.user_id=a.user_id
    WHERE a.is_active AND (
      t.basic_positioning_markdown IS NULL
      OR t.basic_positioning_source_analysis_id IS DISTINCT FROM a.id
      OR t.basic_positioning_version IS DISTINCT FROM a.version
      OR t.basic_positioning_result_schema_version IS DISTINCT FROM a.result_schema_version
      OR t.basic_positioning_updated_at IS DISTINCT FROM a.completed_at
      OR (t.basic_positioning_profile || CASE WHEN t.basic_positioning_markdown IS NULL
          THEN '{}'::jsonb ELSE jsonb_build_object('markdown', t.basic_positioning_markdown) END)
          IS DISTINCT FROM a.result)
  ) THEN
    RAISE EXCEPTION 'POSITIONING_TWIN_COPY_MISMATCH';
  END IF;
END;
$verify$;
