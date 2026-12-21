WITH required_admin_grants(column_name, privilege_type) AS (
  VALUES ('pool_key','SELECT'), ('idle_since','SELECT'), ('started_at','SELECT'),
    ('ready_at','SELECT'), ('max_concurrency','SELECT'), ('startup_timed_out','SELECT'),
    ('document_ready_endpoints','SELECT'), ('document_observed_at','SELECT'), ('desired_operation','SELECT'),
    ('operation_at','SELECT'), ('operation_accepted','SELECT'), ('document_ready_bindings','SELECT'),
    ('document_removal_instances','SELECT'), ('idle_since','UPDATE')
), pool_columns AS (
  SELECT attname, attacl FROM pg_attribute
  WHERE attrelid='public.funasr_ack_node_pools'::regclass AND attnum > 0 AND NOT attisdropped
), declared_grants AS (
  SELECT a.attname AS column_name, g.*
  FROM pool_columns a CROSS JOIN LATERAL aclexplode(a.attacl) g
  WHERE g.grantee IN (0, 'huahuo_admin'::regrole)
)
SELECT 'dedicated_ack_readiness' AS check_name, EXISTS (
  SELECT 1 FROM pg_constraint WHERE conrelid='public.funasr_ack_node_pools'::regclass
    AND conname='document_ack_endpoint_observation' AND convalidated
    AND pg_get_constraintdef(oid) LIKE '%cardinality(document_ready_endpoints) <= 5%'
) AND has_column_privilege('huahuo_worker','public.funasr_ack_node_pools','document_ready_endpoints','UPDATE')
  AND has_column_privilege('huahuo_worker','public.funasr_ack_node_pools','document_observed_at','UPDATE')
  AND has_column_privilege('huahuo_worker','public.funasr_ack_node_pools','desired_operation','UPDATE')
  AND EXISTS (SELECT 1 FROM pg_constraint WHERE conrelid='public.funasr_ack_node_pools'::regclass
    AND conname='funasr_ack_node_pools_desired_operation_check' AND convalidated
    AND pg_get_constraintdef(oid) LIKE '%desired_operation >= 0%'
    AND pg_get_constraintdef(oid) LIKE '%desired_operation <= 5%') AS ok
UNION ALL
-- Catalog ACLs describe precisely what this migration granted, even if the
-- RDS instance administrator happens to have the same name as a local role.
SELECT 'dedicated_ack_admin_admission', NOT EXISTS (
  SELECT 1 FROM required_admin_grants e FULL JOIN declared_grants g
    ON e.column_name=g.column_name AND e.privilege_type=g.privilege_type
  WHERE e.column_name IS NULL OR g.grantee IS DISTINCT FROM 'huahuo_admin'::regrole::oid
    OR g.grantor IS DISTINCT FROM 'huahuo_migrator'::regrole::oid OR g.is_grantable
) AND NOT EXISTS (
  SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) g
  WHERE c.oid='public.funasr_ack_node_pools'::regclass AND g.grantee IN (0, 'huahuo_admin'::regrole)
)
UNION ALL
-- The release runs this statement as the migrator and each actual runtime
-- login. ACK uses the ordinary shared login, local roles have separate grants.
SELECT 'dedicated_ack_runtime_permissions', CASE
  WHEN current_user='huahuo_migrator' THEN true
  WHEN current_user='huahuo_normal' THEN EXISTS (
    SELECT 1 FROM pg_roles r WHERE r.rolname=current_user AND r.rolcanlogin
      AND NOT (r.rolsuper OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication OR r.rolbypassrls)
      AND NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member=r.oid)
  ) AND has_table_privilege('public.funasr_ack_node_pools','SELECT')
    AND has_table_privilege('public.funasr_ack_node_pools','INSERT')
    AND has_table_privilege('public.funasr_ack_node_pools','UPDATE')
    AND NOT has_table_privilege('public.funasr_ack_node_pools','DELETE,TRUNCATE')
    AND NOT has_table_privilege('public.funasr_ack_node_pools',
      'SELECT WITH GRANT OPTION,INSERT WITH GRANT OPTION,UPDATE WITH GRANT OPTION')
    AND NOT has_schema_privilege('public','CREATE')
    AND NOT has_table_privilege('public.schema_migrations','INSERT,UPDATE,DELETE,TRUNCATE')
  WHEN current_user IN ('huahuo_api','huahuo_worker','huahuo_scheduler','huahuo_admin') THEN NOT EXISTS (
    SELECT 1 FROM pool_columns a
    WHERE has_column_privilege('huahuo_admin','public.funasr_ack_node_pools',a.attname,'UPDATE')
      IS DISTINCT FROM (a.attname='idle_since')
  ) AND NOT has_table_privilege('huahuo_admin','public.funasr_ack_node_pools','INSERT,UPDATE,DELETE,TRUNCATE')
  ELSE false END
UNION ALL
SELECT 'document_queue_lookup', EXISTS (
  SELECT 1 FROM pg_index WHERE indrelid='public.tasks'::regclass
    AND indexrelid=to_regclass('public.tasks_pending_document_node') AND indisvalid AND indisready
    AND indpred IS NOT NULL
)
UNION ALL
SELECT 'no_physical_foreign_keys', NOT EXISTS (
  SELECT 1 FROM pg_constraint WHERE connamespace='public'::regnamespace AND contype='f'
)
UNION ALL
SELECT 'document_physical_binding_columns' AS check_name,
  (SELECT count(*) = 2 FROM pg_attribute
   WHERE attrelid = 'public.funasr_ack_node_pools'::regclass AND attnotnull AND NOT attisdropped
     AND ((attname = 'document_ready_bindings' AND atttypid = 'jsonb'::regtype)
       OR (attname = 'document_removal_instances' AND atttypid = 'jsonb'::regtype))) AS ok
UNION ALL
SELECT 'document_physical_binding_permissions',
  has_column_privilege('huahuo_worker', 'public.funasr_ack_node_pools', 'document_ready_bindings', 'UPDATE')
  AND has_column_privilege('huahuo_worker', 'public.funasr_ack_node_pools', 'document_removal_instances', 'UPDATE')
UNION ALL
SELECT 'document_recent_settlement_index',
  EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('public.processing_node_assignments_ack_settled_at')
    AND indisvalid AND indisready);
