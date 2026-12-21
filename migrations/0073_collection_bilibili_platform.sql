-- Move the existing collection policy and every selected topic to Bilibili.
-- Link import providers and historical audit records retain their original identity.
LOCK TABLE public.collection_config, public.collection_topics IN ACCESS EXCLUSIVE MODE;
ALTER TABLE public.collection_config DROP CONSTRAINT collection_config_platforms_check;
ALTER TABLE public.collection_topics DROP CONSTRAINT collection_topics_platform_check;

DO $move$
BEGIN
  UPDATE public.collection_config
  SET platforms = (platforms - 'wechat') || jsonb_build_object('bilibili', platforms -> 'wechat')
  WHERE singleton AND platforms ? 'wechat' AND NOT platforms ? 'bilibili';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'COLLECTION_PLATFORM_MIGRATION_INCOMPLETE';
  END IF;
  UPDATE public.collection_topics SET platform = 'bilibili' WHERE platform = 'wechat';
END;
$move$;
ALTER TABLE public.collection_config
  ADD CONSTRAINT collection_config_platforms_check CHECK (
    jsonb_typeof(platforms) = 'object'
    AND platforms ?& ARRAY['xiaohongshu','douyin','bilibili']
    AND platforms - ARRAY['xiaohongshu','douyin','bilibili'] = '{}'::jsonb
    AND jsonb_array_length(jsonb_path_query_array(platforms, '$.* ? (
      @.type() == "object" && @.enabled.type() == "boolean" &&
      @.default_count.type() == "number" && @.default_count >= 1 &&
      @.default_count <= 1000 && @.default_count.floor() == @.default_count
    )')) = 3
  );

ALTER TABLE public.collection_topics
  ADD CONSTRAINT collection_topics_platform_check CHECK (platform IN ('xiaohongshu','douyin','bilibili'));
