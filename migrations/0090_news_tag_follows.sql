-- One account follows one leaf at most once. Existing articles need no backfill.
CREATE TABLE public.news_tag_follows (
  user_id uuid NOT NULL,
  tag_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, tag_id)
);
CREATE INDEX news_tag_follows_by_tag ON public.news_tag_follows(tag_id, user_id);
CREATE INDEX world_ingest_feed_time ON public.world_ingest_items(first_seen_at DESC, article_id DESC)
  WHERE revoked_at IS NULL AND input_hash IS NOT NULL;

-- The API must not have direct access to the ingestion ledger. Use Beijing
-- civil dates, including yesterday at 00:00, independently of the session zone.
CREATE VIEW public.news_feed_candidates AS
  SELECT a.article_id, a.tag_id, i.first_seen_at, i.input_hash
  FROM public.news_active_article_tags a
  JOIN public.world_ingest_items i ON i.article_id=a.article_id
  WHERE i.revoked_at IS NULL AND i.input_hash IS NOT NULL
    AND i.first_seen_at >= (((statement_timestamp() AT TIME ZONE 'Asia/Shanghai')::date - 1)::timestamp
                            AT TIME ZONE 'Asia/Shanghai')
    AND i.first_seen_at <= statement_timestamp();

REVOKE ALL ON public.news_tag_follows FROM PUBLIC, huahuo_api, huahuo_admin, huahuo_worker, huahuo_scheduler;
REVOKE ALL ON public.news_feed_candidates FROM PUBLIC, huahuo_api, huahuo_admin, huahuo_worker, huahuo_scheduler;
GRANT SELECT, INSERT, DELETE ON public.news_tag_follows TO huahuo_api;
GRANT SELECT(tag_id) ON public.news_tag_follows TO huahuo_admin;
GRANT SELECT(id, parent_id, name, sort_order, enabled) ON public.system_tags TO huahuo_api;
GRANT SELECT ON public.news_feed_candidates TO huahuo_api;
