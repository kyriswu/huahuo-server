SELECT 'asset_list_search_read_access' AS check_name,
  has_column_privilege('huahuo_api', 'public.content_assets', 'title', 'SELECT')
  AND has_column_privilege('huahuo_api', 'public.content_asset_parts', 'content_markdown', 'SELECT')
  AND has_column_privilege('huahuo_api', 'public.content_asset_tags', 'tag_id', 'SELECT')
  AND has_column_privilege('huahuo_api', 'public.asset_tags', 'display_name', 'SELECT')
  AND has_column_privilege('huahuo_api', 'public.content_asset_resource_refs', 'usage', 'SELECT')
  AND has_column_privilege('huahuo_api', 'public.resources', 'file_name', 'SELECT') AS ok;
