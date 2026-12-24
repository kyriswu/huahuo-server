-- Convert only the small admin selection list. Do not rewrite article provenance, the
-- tag dictionary, platform settings, or historical scan cursors. Deploy with old
-- collection writers paused; the scheduler refreshes the source list on its next tick.
SELECT pg_advisory_xact_lock(hashtextextended('system-tags:write', 0));
LOCK TABLE public.collection_topics IN SHARE ROW EXCLUSIVE MODE;

-- A disabled leaf alone must not opt an active parent into paid collection.
-- A disabled parent or root still pauses the resulting selection as before.
WITH old_topics AS (
  DELETE FROM public.collection_topics t
  USING public.system_tags leaf, public.system_tags topic, public.system_tags root
  WHERE leaf.id = t.tag_id AND topic.id = leaf.parent_id
    AND root.id = topic.parent_id AND root.parent_id IS NULL
  RETURNING t.platform, topic.id AS topic_id, t.item_count, leaf.enabled
)
INSERT INTO public.collection_topics(platform,tag_id,item_count)
SELECT t.platform, t.topic_id,
  CASE WHEN bool_or(t.item_count IS NULL)
         AND coalesce(max(t.item_count),0) <= (c.platforms->t.platform->>'default_count')::integer
       THEN NULL ELSE max(t.item_count) END
FROM old_topics t CROSS JOIN public.collection_config c
WHERE c.singleton AND t.enabled
GROUP BY t.platform, t.topic_id, c.platforms
-- An explicit second-level quota wins over inherited settings.
ON CONFLICT (platform,tag_id) DO NOTHING;

COMMENT ON COLUMN public.collection_topics.tag_id IS '平台采集所选的二级系统标签 ID。';
COMMENT ON COLUMN public.collection_topics.item_count IS '每轮本平台该二级主题的条数，空值跟随平台默认数量。';
