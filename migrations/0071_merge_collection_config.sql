-- Run with the 0070 Admin stopped. Preserve the singleton and all topic rows.
-- One schedule and three platform policies move together in this transaction.
LOCK TABLE public.collection_schedule, public.collection_platforms IN ACCESS EXCLUSIVE MODE;

ALTER TABLE public.collection_schedule RENAME TO collection_config;
ALTER TABLE public.collection_config RENAME CONSTRAINT collection_schedule_pkey TO collection_config_pkey;
ALTER TABLE public.collection_config RENAME CONSTRAINT collection_schedule_singleton_check TO collection_config_singleton_check;
ALTER TABLE public.collection_config RENAME CONSTRAINT collection_schedule_daily_minutes_check TO collection_config_daily_minutes_check;
ALTER TABLE public.collection_config
  ADD COLUMN platforms jsonb,
  ADD COLUMN updated_at timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN updated_by uuid;

UPDATE public.collection_config SET platforms = (
  SELECT jsonb_object_agg(platform, jsonb_build_object('enabled', enabled, 'default_count', default_count))
  FROM public.collection_platforms
) WHERE singleton;

ALTER TABLE public.collection_config
  ALTER COLUMN platforms SET NOT NULL,
  ADD CONSTRAINT collection_config_platforms_check CHECK (
    jsonb_typeof(platforms) = 'object'
    AND platforms ?& ARRAY['xiaohongshu','douyin','wechat']
    AND platforms - ARRAY['xiaohongshu','douyin','wechat'] = '{}'::jsonb
    AND jsonb_array_length(jsonb_path_query_array(platforms, '$.* ? (
      @.type() == "object" && @.enabled.type() == "boolean" &&
      @.default_count.type() == "number" && @.default_count >= 1 &&
      @.default_count <= 1000 && @.default_count.floor() == @.default_count
    )')) = 3
  );
COMMENT ON COLUMN public.collection_config.platforms IS '平台标识到启停状态及每个主题每轮默认条数的映射';
COMMENT ON COLUMN public.collection_config.updated_by IS '最后一次保存计划的管理员 ID，迁移时为空';
GRANT UPDATE (platforms, updated_at, updated_by) ON public.collection_config TO huahuo_admin;

-- Only retire rows whose exact values are present in the new singleton.
-- An absent schedule, missing platform or mismatched value rolls back the move.
DO $move$
DECLARE
  moved integer;
BEGIN
  DELETE FROM public.collection_platforms p USING public.collection_config c
  WHERE c.singleton AND c.platforms -> p.platform =
    jsonb_build_object('enabled', p.enabled, 'default_count', p.default_count);
  GET DIAGNOSTICS moved = ROW_COUNT;
  IF moved <> 3 THEN
    RAISE EXCEPTION 'COLLECTION_PLATFORM_MIGRATION_INCOMPLETE';
  END IF;
END;
$move$;
REVOKE SELECT, UPDATE (enabled, default_count) ON public.collection_platforms FROM huahuo_admin;
