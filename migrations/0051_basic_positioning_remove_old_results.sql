-- All live readers and writers now use user_digital_twins exclusively.
-- Only the two redundant columns are retired. Preserve answers and task metadata.
LOCK TABLE public.basic_positioning_analyses IN ACCESS EXCLUSIVE MODE;
DO $verify$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.user_digital_twins t
    LEFT JOIN public.basic_positioning_analyses a ON a.id=t.basic_positioning_source_analysis_id AND a.user_id=t.user_id
    WHERE t.basic_positioning_version>0 AND (a.id IS NULL OR a.version<>t.basic_positioning_version
      OR a.completed_at IS DISTINCT FROM t.basic_positioning_updated_at OR t.basic_positioning_markdown IS NULL)
  ) OR EXISTS (
    SELECT 1 FROM public.basic_positioning_analyses a
    WHERE a.is_active AND NOT EXISTS (
      SELECT 1 FROM public.user_digital_twins t
      WHERE t.user_id=a.user_id AND (
        t.basic_positioning_version > a.version OR (
          t.basic_positioning_version=a.version
          AND t.basic_positioning_source_analysis_id=a.id
          AND t.basic_positioning_result_schema_version=a.result_schema_version
          AND t.basic_positioning_updated_at=a.completed_at
          AND t.basic_positioning_profile || jsonb_build_object('markdown', t.basic_positioning_markdown) = a.result
        )
      )
    )
  ) THEN
    RAISE EXCEPTION 'POSITIONING_CURRENT_REPORT_MISSING';
  END IF;
END;
$verify$;

ALTER TABLE public.basic_positioning_analyses
  DROP COLUMN result,
  DROP COLUMN is_active;

ALTER TABLE public.user_digital_twins
  ADD CONSTRAINT twin_basic_positioning_markdown_required
    CHECK (basic_positioning_version = 0 OR basic_positioning_markdown IS NOT NULL);
