SELECT 'world_asr_parts' AS check_name,
  has_table_privilege('huahuo_worker','public.world_asr_parts','SELECT')
  AND has_table_privilege('huahuo_worker','public.world_asr_parts','INSERT')
  AND has_table_privilege('huahuo_worker','public.world_asr_parts','UPDATE')
  AND has_table_privilege('huahuo_worker','public.world_asr_parts','DELETE')
  AND has_column_privilege('huahuo_scheduler','public.world_asr_parts','task_id','SELECT')
  AND NOT has_column_privilege('huahuo_scheduler','public.world_asr_parts','object_version','SELECT')
  AND NOT has_any_column_privilege('huahuo_api','public.world_asr_parts','SELECT,INSERT,UPDATE')
  -- The RDS platform administrator inherits the migrator, never the runtime login.
  AND (NOT has_any_column_privilege('huahuo_admin','public.world_asr_parts','SELECT,INSERT,UPDATE')
       OR (current_user IN ('huahuo_normal','huahuo_migrator')
           AND pg_has_role('huahuo_admin','huahuo_migrator','USAGE')))
  AND NOT EXISTS (
    SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) g
    WHERE c.oid='public.world_asr_parts'::regclass AND g.grantee IN (0,'huahuo_admin'::regrole)
  )
  AND NOT EXISTS (
    SELECT 1 FROM pg_attribute a CROSS JOIN LATERAL aclexplode(a.attacl) g
    WHERE a.attrelid='public.world_asr_parts'::regclass AND g.grantee IN (0,'huahuo_admin'::regrole)
  ) AS ok
UNION ALL
SELECT 'world_asr_shared_login', current_user <> 'huahuo_normal' OR (
  NOT pg_has_role('huahuo_migrator','USAGE') AND NOT pg_has_role('huahuo_admin','USAGE')
  AND has_table_privilege('public.world_asr_parts','SELECT')
  AND has_table_privilege('public.world_asr_parts','INSERT')
  AND has_table_privilege('public.world_asr_parts','UPDATE')
  AND has_table_privilege('public.world_asr_parts','DELETE')
  AND NOT has_table_privilege('public.world_asr_parts','TRUNCATE')
  AND has_column_privilege('public.world_ingest_items','asr_material','UPDATE')
  AND NOT has_column_privilege('public.world_ingest_items','source_key','UPDATE')
  AND has_column_privilege('public.funasr_jobs','world_article_id','SELECT')
  AND has_column_privilege('public.funasr_allocations','world_only','INSERT'))
UNION ALL
SELECT 'world_asr_owners',
  has_column_privilege('huahuo_worker','public.world_ingest_items','asr_material','UPDATE')
  AND NOT has_column_privilege('huahuo_scheduler','public.world_ingest_items','asr_material','SELECT')
  AND NOT has_column_privilege('huahuo_worker','public.world_ingest_items','source_key','UPDATE')
  AND has_column_privilege('huahuo_api','public.funasr_jobs','world_article_id','SELECT')
  AND has_column_privilege('huahuo_worker','public.funasr_allocations','world_only','INSERT')
  AND EXISTS (SELECT 1 FROM pg_index WHERE indexrelid='public.funasr_jobs_world_waiting'::regclass AND indisvalid)
  AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE connamespace='public'::regnamespace AND contype='f');
