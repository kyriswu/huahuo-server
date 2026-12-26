WITH expected(relation, can_insert_delete, editable) AS (
  VALUES ('system_tags', true, ARRAY['name','description','sort_order','enabled','updated_at']),
         ('collection_config', false, ARRAY['enabled','daily_minutes','platforms','updated_at','updated_by']),
         ('collection_topics', true, ARRAY['item_count'])
), relations AS (
  SELECT e.*, c.oid, c.relacl FROM expected e
  JOIN pg_class c ON c.relnamespace = 'public'::regnamespace AND c.relname=e.relation AND c.relkind='r'
), fields AS (
  SELECT r.*, a.attname, a.attacl, a.attname=ANY(r.editable) AS writable
  FROM relations r JOIN pg_attribute a ON a.attrelid=r.oid AND a.attnum>0 AND NOT a.attisdropped
)
SELECT 'admin_dictionary_tables' AS check_name, (SELECT count(*)=3 FROM relations)
  AND (SELECT count(*)=3 FROM pg_index i JOIN relations r ON r.oid=i.indrelid WHERE i.indisprimary AND i.indisvalid)
  AND EXISTS (SELECT 1 FROM pg_index WHERE indrelid='public.system_tags'::regclass
    AND indisunique AND indnullsnotdistinct AND indisvalid)
  AND (SELECT count(*)=2 FROM pg_index WHERE indisvalid AND indisready AND indexrelid IN (
    'public.system_tags_parent_order_idx'::regclass, 'public.collection_topics_tag_idx'::regclass)) AS ok
UNION ALL
SELECT 'collection_policy', count(*)=2 FROM pg_constraint
WHERE (conrelid, conname) IN (
  ('public.collection_config'::regclass, 'collection_config_platforms_check'),
  ('public.collection_topics'::regclass, 'collection_topics_platform_check')
) AND convalidated AND pg_get_constraintdef(oid) LIKE '%bilibili%'
  AND pg_get_constraintdef(oid) NOT LIKE '%wechat%'
UNION ALL
-- Inspect direct ACLs even when the database operator inherits extra privileges.
SELECT 'admin_table_grants', bool_and(
  (SELECT array_agg(p.privilege_type ORDER BY p.privilege_type) FROM aclexplode(r.relacl) p
   WHERE p.grantee='huahuo_admin'::regrole AND NOT p.is_grantable)
    IS NOT DISTINCT FROM CASE WHEN r.can_insert_delete THEN ARRAY['DELETE','INSERT','SELECT'] ELSE ARRAY['SELECT'] END
  AND NOT EXISTS (SELECT 1 FROM aclexplode(r.relacl) p
    WHERE p.grantee IN (0,'huahuo_api'::regrole,'huahuo_worker'::regrole,'huahuo_scheduler'::regrole))
) FROM relations r
UNION ALL
SELECT 'admin_field_grants', bool_and(
  writable = EXISTS (SELECT 1 FROM aclexplode(attacl) p
    WHERE p.grantee='huahuo_admin'::regrole AND p.privilege_type='UPDATE' AND NOT p.is_grantable)
  AND NOT EXISTS (SELECT 1 FROM aclexplode(attacl) p
    WHERE p.grantee IN (0,'huahuo_api'::regrole,'huahuo_worker'::regrole,'huahuo_scheduler'::regrole))
) FROM fields
UNION ALL
-- Test uses a shared login. Isolated role credentials must retain their narrower grants.
SELECT 'collection_runtime_permissions', CASE
  WHEN current_user='huahuo_migrator' THEN true
  WHEN current_user IN ('huahuo_admin','huahuo_normal') THEN bool_and(
    has_table_privilege(oid,'SELECT')
    AND has_table_privilege(oid,'INSERT')=can_insert_delete
    AND has_table_privilege(oid,'DELETE')=can_insert_delete
    AND has_column_privilege(oid,attname,'UPDATE')=writable)
  WHEN current_user IN ('huahuo_api','huahuo_worker','huahuo_scheduler') THEN bool_and(
    NOT has_table_privilege(oid,'SELECT,INSERT,UPDATE,DELETE')
    AND NOT has_column_privilege(oid,attname,'UPDATE'))
  ELSE false END
FROM fields;
