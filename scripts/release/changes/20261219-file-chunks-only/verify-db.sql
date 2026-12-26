SELECT 'file_document_read_metadata' AS check_name, NOT EXISTS (
  SELECT 1 FROM (VALUES ('summary_markdown','text'),('content_sha256','character'),
    ('source_length','integer'),('char_count','integer'),('chunk_count','integer')) AS e(col,kind)
  WHERE NOT EXISTS (
    SELECT 1 FROM pg_attribute a WHERE a.attrelid='public.file_documents'::regclass
      AND a.attname=e.col AND a.atttypid=to_regtype(e.kind) AND NOT a.attisdropped
  )
) AS ok;
