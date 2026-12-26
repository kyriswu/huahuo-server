SELECT 'scene_constants_column'::text AS check_name, EXISTS (
  SELECT 1 FROM pg_attribute WHERE attrelid='public.ai_template_scenes'::regclass
    AND attname='constants' AND atttypid='jsonb'::regtype AND attnotnull AND NOT attisdropped
) AS ok
UNION ALL
SELECT 'compiled_prompt_column', EXISTS (
  SELECT 1 FROM pg_attribute WHERE attrelid='public.ai_template_runs'::regclass
    AND attname='compiled_prompt' AND atttypid='text'::regtype AND NOT attnotnull AND NOT attisdropped
)
UNION ALL
SELECT 'scene_constants_permissions',
  has_column_privilege('huahuo_admin','public.ai_template_scenes','constants','SELECT,UPDATE')
  AND has_column_privilege('huahuo_api','public.ai_template_scenes','constants','SELECT')
  AND has_column_privilege('huahuo_worker','public.ai_template_scenes','constants','SELECT')
UNION ALL
SELECT 'compiled_prompt_permissions',
  has_column_privilege('huahuo_worker','public.ai_template_runs','compiled_prompt','SELECT,INSERT');
