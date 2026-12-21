-- Add only new Admin tables. Existing callers and their grants stay unchanged.
-- Seed one disabled plan. No user data or existing rows need migration.
-- Global three-level dictionary. Existing asset tags and their owners are unchanged.
CREATE TABLE public.system_tags (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id uuid,
  code text NOT NULL UNIQUE CHECK (code ~ '^[A-Za-z][A-Za-z0-9_-]{0,63}$' AND lower(code) <> 'other'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80 AND name !~ '(^[[:space:]]|[[:space:]]$)'),
  description text CHECK (length(description) <= 500),
  display jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(display) = 'object'),
  sort_order integer NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (parent_id IS DISTINCT FROM id),
  UNIQUE NULLS NOT DISTINCT (parent_id, name)
);
CREATE INDEX system_tags_parent_order_idx ON public.system_tags(parent_id, sort_order, id);
COMMENT ON COLUMN public.system_tags.parent_id IS '一级为空，二级和三级保存直接上级 ID。写入事务校验整条路径及层级。';
GRANT SELECT, INSERT ON public.system_tags TO huahuo_admin;
GRANT UPDATE (name, description, sort_order, enabled, updated_at), DELETE ON public.system_tags TO huahuo_admin;

CREATE TABLE public.collection_config (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled boolean NOT NULL DEFAULT false,
  daily_minutes smallint[] NOT NULL DEFAULT '{360,1080}',
  platforms jsonb NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid,
  CHECK (cardinality(daily_minutes) BETWEEN 1 AND 24 AND array_ndims(daily_minutes) = 1
    AND array_position(daily_minutes, NULL) IS NULL AND 0 <= ALL(daily_minutes) AND 1440 > ALL(daily_minutes)),
  CONSTRAINT collection_config_platforms_check CHECK (
    jsonb_typeof(platforms) = 'object'
    AND platforms ?& ARRAY['xiaohongshu','douyin','bilibili']
    AND platforms - ARRAY['xiaohongshu','douyin','bilibili'] = '{}'::jsonb
    AND jsonb_array_length(jsonb_path_query_array(platforms, '$.* ? (
      @.type() == "object" && @.enabled.type() == "boolean" &&
      @.default_count.type() == "number" && @.default_count >= 1 &&
      @.default_count <= 1000 && @.default_count.floor() == @.default_count
    )')) = 3
  )
);
COMMENT ON COLUMN public.collection_config.daily_minutes IS '每天自北京时间零点起的分钟数，按升序去重';
COMMENT ON COLUMN public.collection_config.platforms IS '平台标识到启停状态及每个主题每轮默认条数的映射';
COMMENT ON COLUMN public.collection_config.updated_by IS '最后一次保存计划的管理员 ID，初始化时为空';
INSERT INTO public.collection_config (platforms) VALUES ('{
  "xiaohongshu":{"enabled":false,"default_count":20},
  "douyin":{"enabled":false,"default_count":20},
  "bilibili":{"enabled":false,"default_count":20}
}'::jsonb);
GRANT SELECT, UPDATE (enabled, daily_minutes, platforms, updated_at, updated_by) ON public.collection_config TO huahuo_admin;

CREATE TABLE public.collection_topics (
  platform text NOT NULL CHECK (platform IN ('xiaohongshu','douyin','bilibili')),
  tag_id uuid NOT NULL,
  item_count integer CHECK (item_count BETWEEN 1 AND 1000),
  PRIMARY KEY (platform, tag_id)
);
COMMENT ON COLUMN public.collection_topics.item_count IS '每轮本平台该主题的条数，空值跟随平台默认数量。只有选中的三级标签才有记录';
CREATE INDEX collection_topics_tag_idx ON public.collection_topics(tag_id);
GRANT SELECT, INSERT, UPDATE (item_count), DELETE ON public.collection_topics TO huahuo_admin;
