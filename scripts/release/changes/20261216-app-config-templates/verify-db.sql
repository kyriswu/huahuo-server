SELECT 'app_config_scope' AS check_name,
  EXISTS (SELECT 1 FROM pg_attribute a JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
    WHERE a.attrelid='public.app_configs'::regclass AND a.attname='access_scope'
      AND a.atttypid='text'::regtype AND a.attnotnull AND NOT a.attisdropped
      AND pg_get_expr(d.adbin,d.adrelid) = '''public''::text')
  AND EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='public.app_configs'::regclass
    AND attname='template_id' AND atttypid='uuid'::regtype AND NOT attnotnull AND NOT attisdropped) AS ok
UNION ALL
SELECT 'app_config_relations',
  EXISTS (SELECT 1 FROM pg_index WHERE indrelid='public.app_config_items'::regclass
    AND indexrelid=to_regclass('public.app_config_items_order') AND indisvalid AND indisready)
  AND EXISTS (SELECT 1 FROM pg_index WHERE indrelid='public.app_configs'::regclass
    AND indexrelid=to_regclass('public.app_configs_template') AND indisvalid AND indisready)
UNION ALL
SELECT 'app_config_permissions',
  has_column_privilege('huahuo_api','public.app_configs','access_scope','SELECT')
  AND NOT EXISTS (
    SELECT 1 FROM (VALUES ('public.app_config_templates'),('public.app_config_items')) AS t(table_name)
    CROSS JOIN (VALUES ('SELECT'),('INSERT'),('UPDATE'),('DELETE')) AS a(action)
    WHERE NOT has_table_privilege('huahuo_admin',t.table_name,a.action)
  );
