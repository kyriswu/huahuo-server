-- One row per user, created on first explicit save. No chat history or automatic backfill.
CREATE TABLE public.user_digital_twins (
  user_id uuid PRIMARY KEY,
  deep_positioning_markdown text,
  deep_positioning_source_thread_id text,
  deep_positioning_version integer NOT NULL DEFAULT 0,
  deep_positioning_updated_at timestamptz,
  language_style_markdown text,
  language_style_source_thread_id text,
  language_style_version integer NOT NULL DEFAULT 0,
  language_style_updated_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((deep_positioning_version = 0 AND deep_positioning_markdown IS NULL
          AND deep_positioning_source_thread_id IS NULL AND deep_positioning_updated_at IS NULL)
      OR (deep_positioning_version > 0 AND deep_positioning_markdown IS NOT NULL
          AND deep_positioning_markdown ~ '[^[:space:]]' AND deep_positioning_source_thread_id IS NOT NULL
          AND deep_positioning_source_thread_id ~ '[^[:space:]]' AND deep_positioning_updated_at IS NOT NULL)),
  CHECK ((language_style_version = 0 AND language_style_markdown IS NULL
          AND language_style_source_thread_id IS NULL AND language_style_updated_at IS NULL)
      OR (language_style_version > 0 AND language_style_markdown IS NOT NULL
          AND language_style_markdown ~ '[^[:space:]]' AND language_style_source_thread_id IS NOT NULL
          AND language_style_source_thread_id ~ '[^[:space:]]' AND language_style_updated_at IS NOT NULL))
);
COMMENT ON TABLE public.user_digital_twins IS '用户主动保存的数字孪生。各维度独立维护当前 Markdown 和来源会话。';
GRANT SELECT, INSERT ON public.user_digital_twins TO huahuo_api;
GRANT UPDATE (deep_positioning_markdown, deep_positioning_source_thread_id, deep_positioning_version,
              deep_positioning_updated_at, language_style_markdown, language_style_source_thread_id,
              language_style_version, language_style_updated_at) ON public.user_digital_twins TO huahuo_api;
