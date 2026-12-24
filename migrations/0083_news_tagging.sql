-- Independent consumer of the immutable article log. No historical work runs in DDL.
CREATE TABLE public.news_tagging_cursor (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  cursor_id bigint NOT NULL DEFAULT 0 CHECK (cursor_id >= 0)
);
INSERT INTO public.news_tagging_cursor DEFAULT VALUES;

CREATE TABLE public.news_tagging_jobs (
  article_id bigint PRIMARY KEY CHECK (article_id BETWEEN 1 AND 4503599627370495),
  input_hash text NOT NULL CHECK (input_hash ~ '^[0-9a-f]{64}$'),
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending','running','tagged','unmatched','insufficient','failed','withdrawn')),
  due_at timestamptz NOT NULL DEFAULT now(),
  lease_token uuid,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  classifier text,
  scores jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(scores)='array'),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((state='running') = (lease_token IS NOT NULL))
);
CREATE INDEX news_tagging_due ON public.news_tagging_jobs(due_at,article_id)
  WHERE state IN ('pending','running');

CREATE TABLE public.news_article_tags (
  article_id bigint NOT NULL CHECK (article_id BETWEEN 1 AND 4503599627370495),
  tag_id uuid NOT NULL,
  score double precision NOT NULL CHECK (score BETWEEN 0 AND 1),
  PRIMARY KEY(article_id,tag_id)
);
CREATE INDEX news_tags_by_tag ON public.news_article_tags(tag_id,article_id);

-- Never expose revoked articles or a disabled branch while a consumer is catching up.
CREATE VIEW public.news_active_article_tags AS
 SELECT a.article_id,a.tag_id,a.score
 FROM public.news_article_tags a
 JOIN public.world_ingest_items i ON i.article_id=a.article_id AND i.revoked_at IS NULL
 JOIN public.system_tags leaf ON leaf.id=a.tag_id AND leaf.enabled
 JOIN public.system_tags parent ON parent.id=leaf.parent_id AND parent.enabled
 JOIN public.system_tags root ON root.id=parent.parent_id AND root.parent_id IS NULL AND root.enabled;

REVOKE ALL ON public.news_tagging_cursor,public.news_tagging_jobs,public.news_article_tags,
  public.news_active_article_tags FROM PUBLIC,huahuo_admin,huahuo_scheduler,huahuo_worker,huahuo_api;
GRANT SELECT, UPDATE(cursor_id) ON public.news_tagging_cursor TO huahuo_worker;
GRANT SELECT, INSERT, UPDATE ON public.news_tagging_jobs TO huahuo_worker;
GRANT SELECT, INSERT, DELETE ON public.news_article_tags TO huahuo_worker;
GRANT SELECT(tag_id) ON public.news_article_tags TO huahuo_admin;
GRANT SELECT ON public.news_active_article_tags TO huahuo_worker;
