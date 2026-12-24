SELECT 'tagging_schema' AS check_name,
  (SELECT count(*) = 4 FROM pg_index WHERE indisprimary AND indisvalid AND indisready
    AND indrelid IN ('public.news_tagging_cursor'::regclass, 'public.news_tagging_jobs'::regclass,
      'public.news_article_tags'::regclass,'public.news_tagging_batches'::regclass))
  AND (SELECT count(*) = 3 FROM pg_index WHERE indisvalid AND indisready AND indexrelid IN
    ('public.news_tagging_due'::regclass,'public.news_tags_by_tag'::regclass,'public.news_tagging_by_day'::regclass))
  AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='public.news_tagging_cursor'::regclass
    AND attname='eligible_from' AND atttypid='timestamptz'::regtype AND NOT attisdropped)
  AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE connamespace='public'::regnamespace AND contype='f') AS ok
UNION ALL
SELECT 'tagging_grants',
  has_column_privilege('huahuo_worker','public.news_tagging_cursor','eligible_from','UPDATE')
  AND has_column_privilege('huahuo_worker','public.news_tagging_cursor','cursor_id','UPDATE')
  AND has_table_privilege('huahuo_worker','public.news_tagging_jobs','INSERT')
  AND has_table_privilege('huahuo_worker','public.news_tagging_jobs','UPDATE')
  AND has_table_privilege('huahuo_worker','public.news_article_tags','INSERT')
  AND has_table_privilege('huahuo_worker','public.news_article_tags','DELETE')
  AND has_table_privilege('huahuo_worker','public.news_active_article_tags','SELECT')
  AND has_column_privilege('huahuo_admin','public.news_article_tags','tag_id','SELECT')
UNION ALL
SELECT 'tagging_runtime',
  CASE WHEN current_user IN ('huahuo_worker','huahuo_normal') THEN
    has_table_privilege('public.news_tagging_jobs','UPDATE')
    AND has_table_privilege('public.news_article_tags','INSERT')
    AND has_table_privilege('public.news_article_tags','DELETE')
    AND has_column_privilege('public.news_tagging_cursor','cursor_id','UPDATE')
    AND has_table_privilege('public.news_active_article_tags','SELECT')
    AND has_column_privilege('public.news_tagging_cursor','eligible_from','UPDATE')
    AND has_table_privilege('public.world_changes','SELECT')
  ELSE true END;
