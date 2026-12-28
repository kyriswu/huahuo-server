WITH expected_grants(relation, role_name, privilege_type) AS (
  VALUES
    ('default_content_assets','huahuo_api','SELECT'),
    ('default_content_assets','huahuo_admin','SELECT'),
    ('default_content_assets','huahuo_admin','INSERT'),
    ('default_content_assets','huahuo_admin','UPDATE'),
    ('default_content_asset_versions','huahuo_api','SELECT'),
    ('default_content_asset_versions','huahuo_worker','SELECT'),
    ('default_content_asset_versions','huahuo_admin','SELECT'),
    ('default_content_asset_versions','huahuo_admin','INSERT'),
    ('default_content_asset_files','huahuo_api','SELECT'),
    ('default_content_asset_files','huahuo_admin','SELECT'),
    ('default_content_asset_files','huahuo_admin','INSERT'),
    ('content_asset_read_parts','huahuo_api','SELECT'),
    ('content_asset_read_parts','huahuo_worker','SELECT')
), declared_grants AS (
  SELECT c.relname::text AS relation, g.*
  FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) g
  WHERE c.relnamespace = 'public'::regnamespace
    AND c.relname IN (SELECT relation FROM expected_grants)
    AND g.grantee IN (0, 'huahuo_api'::regrole, 'huahuo_admin'::regrole,
                      'huahuo_worker'::regrole, 'huahuo_scheduler'::regrole)
)
SELECT 'default_content_asset_tables' AS check_name,
  to_regclass('public.default_content_assets') IS NOT NULL
  AND to_regclass('public.default_content_asset_files') IS NOT NULL
  AND to_regclass('public.default_content_asset_versions') IS NOT NULL
  AND to_regclass('public.content_asset_read_parts') IS NOT NULL AS ok
UNION ALL
SELECT 'default_content_asset_columns', NOT EXISTS (
  SELECT 1 FROM (VALUES ('content_assets','default_asset_unedited','boolean'),('resources','default_asset_file_id','uuid'),('content_asset_parts','shared_default_version_id','uuid')) AS e(tbl,col,kind)
  WHERE NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid=to_regclass('public.'||e.tbl)
    AND a.attname=e.col AND a.atttypid=to_regtype(e.kind) AND NOT a.attisdropped))
UNION ALL
-- Check declared grants independently of the platform administrator's inherited RDS roles.
SELECT 'default_content_asset_declared_grants', NOT EXISTS (
  SELECT 1 FROM expected_grants e FULL JOIN declared_grants g
    ON e.relation=g.relation AND e.privilege_type=g.privilege_type AND e.role_name::regrole=g.grantee
  WHERE e.role_name IS NULL OR g.grantee IS NULL OR g.is_grantable
    OR g.grantor <> 'huahuo_migrator'::regrole
)
UNION ALL
-- The actual shared test login must have exactly the union of runtime grants.
SELECT 'default_content_asset_runtime_permissions', CASE
  WHEN current_user='huahuo_migrator' THEN true
  WHEN current_user IN ('huahuo_normal','huahuo_api','huahuo_admin','huahuo_worker','huahuo_scheduler') THEN
    bool_and(has_table_privilege(current_user,'public.'||t.relation,p.privilege_type) = EXISTS (
      SELECT 1 FROM expected_grants e WHERE e.relation=t.relation AND e.privilege_type=p.privilege_type
        AND (current_user='huahuo_normal' OR e.role_name=current_user)
    ))
  ELSE false END
FROM (SELECT DISTINCT relation FROM expected_grants) t
CROSS JOIN (VALUES ('SELECT'),('INSERT'),('UPDATE'),('DELETE'),('TRUNCATE'),('REFERENCES'),('TRIGGER')) p(privilege_type)
UNION ALL
SELECT 'default_content_asset_resource_constraint', EXISTS (
  SELECT 1 FROM pg_constraint WHERE conrelid='public.resources'::regclass
    AND conname='resources_default_asset_file_check' AND convalidated)
UNION ALL
SELECT 'default_original_storage_columns' AS check_name, count(*)=4 AS ok
FROM pg_attribute WHERE attrelid='public.default_content_asset_files'::regclass
 AND attname IN ('oss_key','oss_bucket','oss_size_bytes','oss_sha256') AND NOT attisdropped
UNION ALL SELECT 'default_original_storage_checks', count(*)=2
FROM pg_constraint WHERE convalidated AND
 ((conrelid='public.resources'::regclass AND conname='resources_default_asset_file_check')
 OR (conrelid='public.default_content_asset_files'::regclass AND conname='default_original_location'))
UNION ALL SELECT 'default_original_resource_index', EXISTS (
 SELECT FROM pg_index WHERE indexrelid='public.resources_default_asset_file'::regclass AND indisvalid)
UNION ALL SELECT 'default_original_no_foreign_keys', NOT EXISTS (
 SELECT FROM pg_constraint WHERE contype='f' AND connamespace='public'::regnamespace);
