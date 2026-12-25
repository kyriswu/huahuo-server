-- NULL until an enabled maintenance worker consumes the log for the first time.
-- Applying the migration must not start the eligibility window.
ALTER TABLE public.news_tagging_cursor ADD COLUMN eligible_from timestamptz;
GRANT UPDATE(eligible_from) ON public.news_tagging_cursor TO huahuo_worker;

-- Retain any existing manifests for audit only. Neither role produces or consumes them now.
REVOKE ALL ON public.news_tagging_batches FROM huahuo_scheduler, huahuo_worker;
COMMENT ON TABLE public.news_tagging_batches IS 'Retired daily manifests. Not used for article tagging.';
COMMENT ON COLUMN public.news_tagging_jobs.collection_date IS 'Beijing date of first discovery, for reporting only.';
