SELECT 'news_article_asset_column' AS check_name, EXISTS (
  SELECT FROM pg_attribute WHERE attrelid='public.content_assets'::regclass
    AND attname='news_article_id' AND atttypid='bigint'::regtype AND NOT attnotnull AND NOT attisdropped
) AS ok
UNION ALL SELECT 'news_article_asset_index', EXISTS (
  SELECT FROM pg_index WHERE indexrelid='public.content_assets_news_article'::regclass
    AND indrelid='public.content_assets'::regclass AND indisvalid AND indisunique AND indisready
    AND pg_get_indexdef(indexrelid) LIKE '%(user_id, news_article_id) WHERE (news_article_id IS NOT NULL)'
)
UNION ALL SELECT 'news_article_no_foreign_keys', NOT EXISTS (
  SELECT FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace
);
