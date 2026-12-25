SELECT 'news_feed_indexes' AS check_name,
  (SELECT count(*)=3 FROM pg_index WHERE indisvalid AND indisready AND indexrelid IN
    ('public.news_tag_follows_pkey'::regclass,'public.news_tag_follows_by_tag'::regclass,
     'public.world_ingest_feed_time'::regclass))
  AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE connamespace='public'::regnamespace AND contype='f') AS ok
UNION ALL
SELECT 'news_domain_access',
  has_column_privilege('huahuo_api','public.system_tags','parent_id','SELECT')
  AND has_column_privilege('huahuo_api','public.system_tags','enabled','SELECT')
  AND has_column_privilege('huahuo_api','public.system_tags','name','SELECT')
  AND has_column_privilege('huahuo_api','public.system_tags','id','SELECT')
  AND has_column_privilege('huahuo_api','public.news_feed_candidates','tag_id','SELECT')
UNION ALL
SELECT 'news_feed_access',
  has_table_privilege('huahuo_api','public.news_tag_follows','SELECT')
  AND has_table_privilege('huahuo_api','public.news_tag_follows','INSERT')
  AND has_table_privilege('huahuo_api','public.news_tag_follows','DELETE')
  AND has_table_privilege('huahuo_api','public.news_feed_candidates','SELECT')
  AND has_column_privilege('huahuo_admin','public.news_tag_follows','tag_id','SELECT')
  AND has_column_privilege('huahuo_api','public.system_tags','sort_order','SELECT')
  AND has_column_privilege('huahuo_api','public.system_tags','display','SELECT')
  AND NOT has_column_privilege('huahuo_api','public.system_tags','display','UPDATE')
  AND has_column_privilege('huahuo_admin','public.system_tags','display','UPDATE')
  AND NOT has_any_column_privilege('huahuo_api','public.world_ingest_items','SELECT,INSERT,UPDATE')
  AND NOT has_any_column_privilege('huahuo_worker','public.news_tag_follows','SELECT,INSERT,UPDATE')
  AND NOT has_table_privilege('huahuo_worker','public.news_tag_follows','DELETE')
  AND NOT has_any_column_privilege('huahuo_scheduler','public.news_tag_follows','SELECT,INSERT,UPDATE')
  AND NOT has_table_privilege('huahuo_scheduler','public.news_tag_follows','DELETE')
UNION ALL
SELECT 'news_feed_runtime', current_user <> 'huahuo_normal' OR (
  has_table_privilege('public.news_tag_follows','SELECT')
  AND has_table_privilege('public.news_tag_follows','INSERT')
  AND has_table_privilege('public.news_tag_follows','DELETE')
  AND has_table_privilege('public.news_feed_candidates','SELECT')
  AND has_column_privilege('public.system_tags','sort_order','SELECT')
  AND has_column_privilege('public.system_tags','display','SELECT')
);
