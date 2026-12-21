-- Admin settings only. Article ingestion and personal asset tags are independent.
GRANT UPDATE (name, description, sort_order, enabled, updated_at), DELETE ON public.system_tags TO huahuo_admin;

CREATE TABLE public.collection_schedule (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  enabled boolean NOT NULL DEFAULT false,
  daily_minutes smallint[] NOT NULL DEFAULT '{360,1080}',
  CHECK (cardinality(daily_minutes) BETWEEN 1 AND 24 AND array_ndims(daily_minutes) = 1
    AND array_position(daily_minutes, NULL) IS NULL AND 0 <= ALL(daily_minutes) AND 1440 > ALL(daily_minutes))
);
COMMENT ON COLUMN public.collection_schedule.daily_minutes IS '每天自北京时间零点起的分钟数，按升序去重';
INSERT INTO public.collection_schedule DEFAULT VALUES;

CREATE TABLE public.collection_platforms (
  platform text PRIMARY KEY CHECK (platform IN ('xiaohongshu','douyin','wechat')),
  enabled boolean NOT NULL DEFAULT false,
  default_count integer NOT NULL DEFAULT 20 CHECK (default_count BETWEEN 1 AND 1000)
);
INSERT INTO public.collection_platforms(platform) VALUES ('xiaohongshu'),('douyin'),('wechat');

CREATE TABLE public.collection_topics (
  platform text NOT NULL CHECK (platform IN ('xiaohongshu','douyin','wechat')),
  tag_id uuid NOT NULL,
  item_count integer CHECK (item_count BETWEEN 1 AND 1000),
  PRIMARY KEY (platform, tag_id)
);
COMMENT ON COLUMN public.collection_topics.item_count IS '每轮本平台该主题的条数，空值跟随平台默认数量。只有选中的三级标签才有记录';
CREATE INDEX collection_topics_tag_idx ON public.collection_topics(tag_id);
GRANT SELECT, UPDATE (enabled, daily_minutes) ON public.collection_schedule TO huahuo_admin;
GRANT SELECT, UPDATE (enabled, default_count) ON public.collection_platforms TO huahuo_admin;
GRANT SELECT, INSERT, UPDATE (item_count), DELETE ON public.collection_topics TO huahuo_admin;
