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
SELECT 'no_business_foreign_keys', NOT EXISTS (
 SELECT 1 FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace
);
