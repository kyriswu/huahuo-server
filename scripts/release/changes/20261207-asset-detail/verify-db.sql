SELECT 'outline_template_title_projection' AS check_name,
       array_agg(attname::text ORDER BY attnum) = ARRAY['template_version', 'item_key', 'title']
       AND array_agg(atttypid ORDER BY attnum) = ARRAY['integer'::regtype::oid, 'text'::regtype::oid, 'text'::regtype::oid] AS ok
FROM pg_attribute
WHERE attrelid = 'public.ai_outline_template_titles'::regclass AND attnum > 0 AND NOT attisdropped
UNION ALL
SELECT 'outline_template_title_api_grant', EXISTS (
  SELECT 1 FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) g
  WHERE c.oid = 'public.ai_outline_template_titles'::regclass AND c.relkind = 'v'
    AND g.grantor = 'huahuo_migrator'::regrole AND g.grantee = 'huahuo_api'::regrole
    AND g.privilege_type = 'SELECT' AND NOT g.is_grantable
)
UNION ALL
SELECT 'outline_template_title_readable', CASE WHEN current_user IN ('huahuo_normal', 'huahuo_api')
  THEN has_table_privilege(current_user, 'public.ai_outline_template_titles', 'SELECT') ELSE true END
UNION ALL
SELECT 'outline_template_version_lookup', EXISTS (
  SELECT 1 FROM pg_index
  WHERE indexrelid = 'public.ai_template_versions_pkey'::regclass
    AND indisprimary AND indisready AND indisvalid
);
