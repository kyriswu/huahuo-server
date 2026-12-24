-- The collection owner submits one immutable daily manifest. No history is scheduled here.
CREATE TABLE public.news_tagging_batches (
  collection_date date PRIMARY KEY,
  batch_id text NOT NULL UNIQUE CHECK (btrim(batch_id) <> ''),
  new_article_ids bigint[] NOT NULL CHECK (
    cardinality(new_article_ids) = 0 OR (
      array_ndims(new_article_ids) = 1 AND array_position(new_article_ids, NULL) IS NULL
      AND 0 < ALL(new_article_ids) AND 4503599627370495 >= ALL(new_article_ids)
    )
  ),
  received_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  expanded_at timestamptz
);
CREATE INDEX news_tagging_batches_pending ON public.news_tagging_batches(collection_date)
  WHERE expanded_at IS NULL;

-- Pre-batch jobs remain auditable. The new worker never automatically claims unassigned work.
ALTER TABLE public.news_tagging_jobs ADD COLUMN collection_date date;
CREATE INDEX news_tagging_by_day ON public.news_tagging_jobs(collection_date, state);

REVOKE ALL ON public.news_tagging_batches FROM PUBLIC,huahuo_admin,huahuo_scheduler,huahuo_worker,huahuo_api;
GRANT INSERT(collection_date,batch_id,new_article_ids), SELECT(collection_date,batch_id,new_article_ids)
  ON public.news_tagging_batches TO huahuo_scheduler,huahuo_worker;
GRANT SELECT, UPDATE(expanded_at) ON public.news_tagging_batches TO huahuo_worker;
