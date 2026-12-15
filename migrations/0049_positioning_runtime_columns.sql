-- 0048 narrowed INSERT for huahuo_api. The shared test login may still have the
-- old table grant from 0043. Match the API's columns in the same transaction
-- so current chat saves remain available before runtime grants are reconciled.
DO $positioning_runtime$
DECLARE
  runtime_oid oid := to_regrole('huahuo_normal');
BEGIN
  IF runtime_oid IS NOT NULL AND has_table_privilege(runtime_oid,'public.user_digital_twins','INSERT') THEN
    REVOKE INSERT ON public.user_digital_twins FROM huahuo_normal;
    GRANT INSERT (user_id, deep_positioning_markdown, deep_positioning_source_thread_id,
      deep_positioning_version, deep_positioning_updated_at, language_style_markdown,
      language_style_source_thread_id, language_style_version, language_style_updated_at)
      ON public.user_digital_twins TO huahuo_normal;
    IF has_table_privilege(runtime_oid,'public.user_digital_twins','INSERT') THEN
      RAISE EXCEPTION 'POSITIONING_TABLE_INSERT_STILL_GRANTED';
    END IF;
  END IF;
END;
$positioning_runtime$;
