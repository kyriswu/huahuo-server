CREATE INDEX asset_graph_document_profiles ON asset_graph_profiles(user_id, asset_id)
  WHERE resource_id IS NOT NULL;

CREATE OR REPLACE VIEW asset_graph_visible_profiles AS
  SELECT p.* FROM asset_graph_profiles p JOIN content_assets a
    ON a.user_id=p.user_id AND a.content_asset_id=p.asset_id AND a.state='active'
  WHERE (p.resource_id IS NULL AND cardinality(p.phrases)>0)
    OR (p.resource_id IS NOT NULL AND a.asset_kind='file' AND a.processing_status='ready'
      AND EXISTS (
        SELECT 1 FROM content_asset_parts raw WHERE raw.content_asset_id=p.asset_id
          AND raw.part='raw' AND raw.part_revision_id=p.source_revision
      )
      AND EXISTS (
        SELECT 1 FROM (
          SELECT r.resource_id,r.object_version FROM content_asset_resource_refs ref
          JOIN resources r ON r.resource_id=ref.resource_id AND r.user_id=p.user_id AND r.status='ready'
          WHERE ref.content_asset_id=p.asset_id AND ref.usage='original'
          ORDER BY (ref.anchor IS NULL OR ref.anchor='raw') DESC,ref.ref_order LIMIT 1
        ) original WHERE original.resource_id=p.resource_id AND original.object_version=p.object_version
      )
    );
