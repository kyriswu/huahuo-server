SELECT 'outline_selection' AS check_name, EXISTS (
 SELECT 1 FROM pg_attribute a WHERE a.attrelid='public.content_assets'::regclass
 AND a.attname='selected_outline_run_id' AND a.atttypid='uuid'::regtype
 AND NOT a.attnotnull AND NOT a.attisdropped
 AND (current_user NOT IN ('huahuo_api','huahuo_worker','huahuo_normal') OR
      (has_column_privilege(current_user,a.attrelid,a.attnum,'SELECT')
       AND has_column_privilege(current_user,a.attrelid,a.attnum,'UPDATE')
       AND has_table_privilege(current_user,'public.ai_template_runs','SELECT')))
) AS ok
UNION ALL
SELECT 'outline_result_indexes', count(*)=2 FROM pg_index
WHERE indrelid='public.ai_template_runs'::regclass AND indisvalid AND indisready
 AND (indisprimary OR indexrelid=to_regclass('public.ai_template_outline_results_idx'))
UNION ALL
SELECT 'insight_scene_constraints' AS check_name, count(*) = 3 AS ok
FROM pg_constraint
WHERE connamespace = 'public'::regnamespace AND convalidated AND contype = 'c'
  AND conname IN ('ai_template_scenes_scene_key_check', 'ai_template_runs_scene_key_check', 'ai_template_runs_source_check')
  AND pg_get_constraintdef(oid) LIKE '%content_asset_insight%'
UNION ALL
SELECT 'insight_task_constraint', EXISTS (
  SELECT 1 FROM pg_constraint WHERE conrelid = 'public.tasks'::regclass
    AND conname = 'tasks_check' AND convalidated AND pg_get_constraintdef(oid) LIKE '%content-asset.insight%'
)
UNION ALL
SELECT 'insight_indexes', count(*) = 3
FROM pg_index
WHERE indisvalid AND indisready AND indpred IS NOT NULL AND (
  (indexrelid = to_regclass('public.ai_template_insight_success') AND indisunique
    AND pg_get_indexdef(indexrelid) LIKE '%(user_id, content_asset_id)%content_asset_insight%succeeded%')
  OR (indexrelid = to_regclass('public.tasks_insight_active') AND indisunique
    AND pg_get_indexdef(indexrelid) LIKE '%(user_id, external_reference)%content-asset.insight%succeeded%failed%cancelled%')
  OR (indexrelid = to_regclass('public.tasks_insight_latest')
    AND pg_get_indexdef(indexrelid) LIKE '%(user_id, external_reference, created_at DESC, id DESC)%content-asset.insight%')
)
UNION ALL
SELECT 'insight_template_access', current_user NOT IN ('huahuo_api', 'huahuo_worker', 'huahuo_normal') OR (
  has_table_privilege(current_user, 'public.ai_template_published', 'SELECT')
  AND has_table_privilege(current_user, 'public.ai_template_runs', 'SELECT')
  AND has_table_privilege(current_user, 'public.ai_template_runs', 'INSERT')
  AND has_table_privilege(current_user, 'public.ai_template_runs', 'UPDATE')
)
UNION ALL
SELECT 'insight_scheduler_access', current_user <> 'huahuo_scheduler' OR (
  (SELECT bool_and(has_column_privilege(current_user, 'public.ai_template_runs', name, 'SELECT'))
    FROM unnest(ARRAY['id','scene_key','state']) AS cols(name))
  AND (SELECT bool_and(has_column_privilege(current_user, 'public.ai_template_runs', name, 'UPDATE'))
    FROM unnest(ARRAY['state','error_code','error_status','finished_at']) AS cols(name))
  AND NOT has_column_privilege(current_user, 'public.ai_template_runs', 'result_text', 'SELECT')
)
UNION ALL
SELECT 'no_business_foreign_keys', NOT EXISTS (
  SELECT 1 FROM pg_constraint WHERE contype = 'f' AND connamespace = 'public'::regnamespace
);
