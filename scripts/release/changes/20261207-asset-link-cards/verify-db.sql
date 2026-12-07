SELECT 'link_card_json_snapshot' AS check_name, ('{"title":"test"}' IS JSON OBJECT) AS ok
UNION ALL
SELECT 'link_card_source_columns', count(*) = 3
FROM pg_attribute
WHERE attnum > 0 AND NOT attisdropped AND (attrelid, attname, atttypid) IN (
    ('public.content_jobs'::regclass, 'source_platform', 'text'::regtype),
    ('public.content_jobs'::regclass, 'outline_task_id', 'uuid'::regtype),
    ('public.task_inputs'::regclass, 'body', 'text'::regtype)
)
UNION ALL
SELECT 'link_card_lookup_indexes', count(*) = 3
FROM pg_index WHERE indisready AND indisvalid AND indexrelid IN (
    'public.content_jobs_content_asset_idx'::regclass, 'public.tasks_pkey'::regclass, 'public.task_inputs_pkey'::regclass
)
UNION ALL
SELECT 'link_card_api_reads', bool_and(
    has_table_privilege('huahuo_api', relation, 'SELECT')
    AND (current_user <> 'huahuo_normal' OR has_table_privilege(current_user, relation, 'SELECT'))
)
FROM (VALUES ('public.content_assets'), ('public.content_jobs'), ('public.tasks'), ('public.task_inputs')) AS required(relation);
