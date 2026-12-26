-- Only newly accepted source versions produce receipts. Existing assets stay browsable.
ALTER TABLE content_events ADD COLUMN graph_source jsonb, ADD COLUMN graph_due_at timestamptz,
  ADD COLUMN graph_attempts smallint NOT NULL DEFAULT 0;
CREATE INDEX content_events_graph_due ON content_events(graph_due_at, occurred_at, event_id)
  WHERE graph_due_at IS NOT NULL;
CREATE TABLE asset_graph_accounts (
  user_id uuid PRIMARY KEY, version bigint NOT NULL DEFAULT 0, lease uuid, lease_until timestamptz
);
CREATE TABLE asset_graph_profiles (
  user_id uuid NOT NULL, asset_id uuid NOT NULL, source_revision uuid NOT NULL,
  resource_id uuid, object_version text, phrases text[] NOT NULL, epoch bigint NOT NULL DEFAULT 0,
  index_pending boolean NOT NULL DEFAULT true, published_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(user_id, asset_id)
);
CREATE INDEX asset_graph_index_pending ON asset_graph_profiles(published_at) WHERE index_pending;
CREATE INDEX asset_graph_recent_profiles ON asset_graph_profiles(user_id,published_at DESC,asset_id) WHERE cardinality(phrases)>0;
CREATE TABLE asset_graph_edges (
  user_id uuid NOT NULL, asset_lo uuid NOT NULL, asset_hi uuid NOT NULL,
  support_mask smallint NOT NULL CHECK (support_mask BETWEEN 1 AND 3),
  lo_epoch bigint NOT NULL, hi_epoch bigint NOT NULL, CHECK(asset_lo < asset_hi),
  PRIMARY KEY(user_id,asset_lo,asset_hi)
);
CREATE INDEX asset_graph_edges_hi ON asset_graph_edges(user_id,asset_hi,asset_lo);
CREATE INDEX asset_graph_lo_selects ON asset_graph_edges(user_id,asset_lo,asset_hi) WHERE (support_mask & 1) <> 0;
CREATE INDEX asset_graph_hi_selects ON asset_graph_edges(user_id,asset_hi,asset_lo) WHERE (support_mask & 2) <> 0;
CREATE INDEX content_assets_graph_recent ON content_assets(user_id,created_at DESC,content_asset_id DESC) WHERE state='active';
CREATE VIEW asset_graph_visible_profiles AS
  SELECT p.* FROM asset_graph_profiles p JOIN content_assets a
    ON a.user_id=p.user_id AND a.content_asset_id=p.asset_id AND a.state='active'
  WHERE cardinality(p.phrases)>0 AND (p.resource_id IS NULL OR EXISTS (
    SELECT 1 FROM content_asset_resource_refs ref JOIN resources r ON r.resource_id=ref.resource_id
    WHERE ref.content_asset_id=p.asset_id AND ref.usage='original' AND r.user_id=p.user_id
      AND r.status='ready' AND r.object_version=p.object_version AND r.resource_id=p.resource_id
  ));
CREATE VIEW asset_graph_visible_edges AS
  SELECT e.* FROM asset_graph_edges e
    JOIN asset_graph_visible_profiles l ON l.user_id=e.user_id AND l.asset_id=e.asset_lo AND l.epoch=e.lo_epoch
    JOIN asset_graph_visible_profiles h ON h.user_id=e.user_id AND h.asset_id=e.asset_hi AND h.epoch=e.hi_epoch;
GRANT SELECT ON asset_graph_visible_profiles,asset_graph_visible_edges TO huahuo_api,huahuo_worker;
GRANT SELECT ON asset_graph_profiles, asset_graph_accounts, asset_graph_edges TO huahuo_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON asset_graph_profiles, asset_graph_accounts, asset_graph_edges TO huahuo_worker;
