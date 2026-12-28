-- Keep source_id as the original link for asset readers. Deleted assets retain the binding.
ALTER TABLE public.content_assets ADD COLUMN news_article_id bigint;
CREATE UNIQUE INDEX content_assets_news_article ON public.content_assets(user_id, news_article_id)
  WHERE news_article_id IS NOT NULL;
