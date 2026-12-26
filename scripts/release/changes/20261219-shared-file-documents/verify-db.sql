SELECT 'file_document_metadata' AS check_name, NOT EXISTS (
  SELECT 1 FROM (VALUES ('summary_markdown','text'),('resource_id','uuid'),('object_version','text'),
    ('content_sha256','character'),('source_length','integer'),('chunk_count','integer')) AS e(col,kind)
  WHERE NOT EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid='public.file_documents'::regclass
    AND a.attname=e.col AND a.atttypid=to_regtype(e.kind) AND NOT a.attisdropped)
) AS ok
UNION ALL
SELECT 'file_document_bindings', (SELECT count(*)=3 FROM pg_attribute
  WHERE (attrelid='public.content_asset_parts'::regclass AND attname IN ('file_document_id','pending_file_document_id')
    OR attrelid='public.chat_attachment_contents'::regclass AND attname='file_document_id')
    AND atttypid='uuid'::regtype AND NOT attisdropped)
UNION ALL
SELECT 'file_document_resource_version', EXISTS (SELECT 1 FROM pg_index
  WHERE indexrelid='public.file_documents_resource_version'::regclass AND indisunique AND indisvalid AND indisready)
UNION ALL
SELECT 'file_document_parse_task', EXISTS (SELECT 1 FROM pg_constraint
  WHERE conrelid='public.tasks'::regclass AND conname='tasks_check' AND convalidated
  AND position('file-document.parse' IN pg_get_constraintdef(oid))>0)
UNION ALL
SELECT 'file_document_permissions',
  NOT EXISTS (SELECT 1 FROM (VALUES ('huahuo_api','SELECT'),('huahuo_api','INSERT'),('huahuo_api','UPDATE'),
    ('huahuo_worker','SELECT'),('huahuo_worker','INSERT'),('huahuo_worker','UPDATE'),('huahuo_worker','DELETE')) AS expected(role_name,privilege_name)
    WHERE NOT has_table_privilege(role_name,'public.file_documents',privilege_name))
  AND has_table_privilege('huahuo_scheduler','public.file_documents','SELECT')
  AND has_table_privilege('huahuo_admin','public.file_documents','SELECT');
