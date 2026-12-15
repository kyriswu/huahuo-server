-- Maintenance only: drain old API/Workers and verify a recovery snapshot before cutover.
-- Exclude old activations until the active report is copied, compared and retired.
LOCK TABLE public.basic_positioning_analyses IN ACCESS EXCLUSIVE MODE;

ALTER TABLE public.user_digital_twins
  ADD COLUMN basic_positioning_markdown text,
  ADD COLUMN basic_positioning_profile jsonb,
  ADD COLUMN basic_positioning_source_analysis_id uuid,
  ADD COLUMN basic_positioning_version bigint NOT NULL DEFAULT 0,
  ADD COLUMN basic_positioning_result_schema_version text,
  ADD COLUMN basic_positioning_updated_at timestamptz,
  ADD CONSTRAINT twin_basic_positioning_complete CHECK (
    (basic_positioning_version = 0 AND basic_positioning_source_analysis_id IS NULL
      AND basic_positioning_profile IS NULL AND basic_positioning_markdown IS NULL
      AND basic_positioning_result_schema_version IS NULL AND basic_positioning_updated_at IS NULL)
    OR (basic_positioning_version > 0 AND basic_positioning_source_analysis_id IS NOT NULL
      AND basic_positioning_updated_at IS NOT NULL
      AND basic_positioning_result_schema_version IS NOT NULL
      AND basic_positioning_result_schema_version ~ '[^[:space:]]'
      AND (basic_positioning_markdown IS NULL OR basic_positioning_markdown ~ '[^[:space:]]')
      AND basic_positioning_profile IS NOT NULL
      AND jsonb_typeof(basic_positioning_profile) = 'object'
      AND basic_positioning_profile ?& ARRAY['facts','recommendations']
      AND jsonb_typeof(basic_positioning_profile->'facts') = 'object'
      AND jsonb_typeof(basic_positioning_profile->'recommendations') = 'object'
      AND basic_positioning_profile - 'facts' - 'recommendations' = '{}'::jsonb)
  );

-- A later submission may be pending, failed or have finished out of order.
-- Only the existing activation flag identifies the report the user can see.
INSERT INTO public.user_digital_twins
  (user_id, basic_positioning_source_analysis_id, basic_positioning_version,
   basic_positioning_result_schema_version, basic_positioning_updated_at,
   basic_positioning_markdown, basic_positioning_profile)
SELECT a.user_id, a.id, a.version, a.result_schema_version, a.completed_at,
       a.result->>'markdown', a.result - 'markdown'
FROM public.basic_positioning_analyses a JOIN public.users u ON u.id=a.user_id
WHERE a.is_active AND u.deleted_at IS NULL
ON CONFLICT (user_id) DO UPDATE SET
  basic_positioning_source_analysis_id=EXCLUDED.basic_positioning_source_analysis_id,
  basic_positioning_version=EXCLUDED.basic_positioning_version,
  basic_positioning_result_schema_version=EXCLUDED.basic_positioning_result_schema_version,
  basic_positioning_updated_at=EXCLUDED.basic_positioning_updated_at,
  basic_positioning_markdown=EXCLUDED.basic_positioning_markdown,
  basic_positioning_profile=EXCLUDED.basic_positioning_profile;

-- Missing owners or lossy conversions must stop the whole transaction.
DO $verify$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.basic_positioning_analyses a
    LEFT JOIN public.user_digital_twins t ON t.user_id=a.user_id
    WHERE a.is_active AND (
      t.basic_positioning_source_analysis_id IS DISTINCT FROM a.id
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

-- The dependent checks and partial unique index are local to the retired columns.
ALTER TABLE public.basic_positioning_analyses DROP COLUMN result RESTRICT, DROP COLUMN is_active RESTRICT;
COMMENT ON TABLE public.user_digital_twins IS '每个账号一行，独立保存当前基础定位、深度定位和表达风格。';

REVOKE INSERT ON public.user_digital_twins FROM huahuo_api;
GRANT INSERT (user_id, deep_positioning_markdown, deep_positioning_source_thread_id,
              deep_positioning_version, deep_positioning_updated_at, language_style_markdown,
              language_style_source_thread_id, language_style_version, language_style_updated_at)
  ON public.user_digital_twins TO huahuo_api;
-- ON CONFLICT reads the source metadata via EXCLUDED. The report bodies use
-- bound parameters on both paths, so the Worker cannot read stored reports.
GRANT SELECT (user_id, basic_positioning_version, basic_positioning_source_analysis_id,
              basic_positioning_result_schema_version, basic_positioning_updated_at),
  INSERT (user_id, basic_positioning_source_analysis_id, basic_positioning_version,
          basic_positioning_result_schema_version, basic_positioning_updated_at,
          basic_positioning_markdown, basic_positioning_profile),
  UPDATE (basic_positioning_source_analysis_id, basic_positioning_version,
          basic_positioning_result_schema_version, basic_positioning_updated_at,
          basic_positioning_markdown, basic_positioning_profile)
  ON public.user_digital_twins TO huahuo_worker;
