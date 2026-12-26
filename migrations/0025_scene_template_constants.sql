-- Scene constants are ordinary settings, independent of template publication history.
-- Nullable compiled prompts retain in-flight worker payloads after a setting changes.
ALTER TABLE public.ai_template_scenes ADD COLUMN constants jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE public.ai_template_runs ADD COLUMN compiled_prompt text;
GRANT SELECT (scene_key, constants) ON public.ai_template_scenes TO huahuo_api, huahuo_worker;
