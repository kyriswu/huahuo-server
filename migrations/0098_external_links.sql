-- A row exists only after the original work has been verified. No history backfill.
CREATE TABLE public.external_links (
  id text PRIMARY KEY,
  platform text NOT NULL CHECK (platform IN ('xiaohongshu','douyin','bilibili','wechat','wechat_channels')),
  platform_item_id text NOT NULL CHECK (length(platform_item_id) BETWEEN 1 AND 256),
  part_id text NOT NULL DEFAULT '',
  access_scope text NOT NULL,
  access_url text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT external_links_target UNIQUE (platform, platform_item_id, part_id, access_scope)
);
REVOKE ALL ON public.external_links FROM PUBLIC, huahuo_api, huahuo_admin, huahuo_worker, huahuo_scheduler;
GRANT SELECT, INSERT, UPDATE (access_url, updated_at) ON public.external_links TO huahuo_api;

-- An owned news asset may outlive the feed window. Expose only the active
-- material hash, never the collection ledger or its credentials.
CREATE VIEW public.external_link_articles AS
  SELECT article_id, input_hash FROM public.world_ingest_items
  WHERE revoked_at IS NULL AND input_hash IS NOT NULL;
REVOKE ALL ON public.external_link_articles FROM PUBLIC, huahuo_api, huahuo_admin, huahuo_worker, huahuo_scheduler;
GRANT SELECT ON public.external_link_articles TO huahuo_api;
