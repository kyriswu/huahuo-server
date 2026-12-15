-- This projection exposes file metadata without granting Admin access to task input bodies.
CREATE VIEW public.admin_document_asset_parse_files AS
SELECT t.id AS task_id, t.user_id, input.payload->>'fileName' AS file_name
FROM public.tasks t
JOIN public.task_inputs i ON i.id=t.input_id AND i.user_id=t.user_id
  AND i.workspace_id IS NOT DISTINCT FROM t.workspace_id
CROSS JOIN LATERAL (
  SELECT CASE WHEN i.body IS JSON OBJECT THEN i.body::json END AS payload
) input
WHERE t.kind='content-asset.extract-original'
  AND input.payload IS NOT NULL AND input.payload->>'source' IS NULL;

GRANT SELECT ON public.admin_document_asset_parse_files TO huahuo_admin;
