-- Keep historical display names readable without granting access to template prompts.
CREATE VIEW public.ai_outline_template_titles AS
SELECT version.revision AS template_version, item->>'itemKey' AS item_key, item->>'title' AS title
FROM public.ai_template_versions AS version
CROSS JOIN LATERAL jsonb_array_elements(version.catalog->'items') AS item
WHERE version.scene_key = 'content_asset_outline' AND item->>'kind' = 'template';

GRANT SELECT ON public.ai_outline_template_titles TO huahuo_api;
