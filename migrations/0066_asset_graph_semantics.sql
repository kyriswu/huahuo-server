-- Pre-launch graph reset. All asset content and business events are retained.
-- Existing consumers must be drained before changing the derived graph schema.
DROP VIEW asset_graph_visible_edges, asset_graph_visible_profiles;
DROP TABLE asset_graph_edges, asset_graph_profiles;
DROP TABLE asset_graph_fragments, asset_graph_mentions, asset_graph_sources, asset_graph_recommendations;
TRUNCATE asset_graph_accounts;
UPDATE content_events SET graph_source=NULL,graph_due_at=NULL,graph_attempts=0,graph_outcome=NULL
WHERE graph_source IS NOT NULL OR graph_due_at IS NOT NULL OR graph_outcome IS NOT NULL;

CREATE TABLE asset_graph_sources (
  index_generation bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  source_version uuid NOT NULL,
  part text NOT NULL CHECK(part IN ('outline','raw')),
  recommendations_ready boolean NOT NULL DEFAULT false,
  semantics jsonb NOT NULL CHECK (jsonb_typeof(semantics)='array' AND jsonb_array_length(semantics)<=3),
  indexed boolean NOT NULL DEFAULT false,
  retire_at timestamptz
);
CREATE UNIQUE INDEX asset_graph_current_source ON asset_graph_sources(user_id,asset_id) WHERE retire_at IS NULL;
CREATE INDEX asset_graph_retired_source ON asset_graph_sources(retire_at,index_generation) WHERE retire_at IS NOT NULL;

CREATE TABLE asset_graph_recommendations (
  user_id uuid NOT NULL,
  src uuid NOT NULL,
  dst uuid NOT NULL,
  CHECK(src<>dst),
  PRIMARY KEY(user_id,src,dst)
);
CREATE INDEX asset_graph_recommendations_reverse ON asset_graph_recommendations(user_id,dst,src);

GRANT SELECT,INSERT,UPDATE,DELETE ON asset_graph_sources,asset_graph_recommendations TO huahuo_worker;
GRANT SELECT ON asset_graph_recommendations TO huahuo_api;
GRANT USAGE ON SEQUENCE asset_graph_sources_index_generation_seq TO huahuo_worker;
GRANT SELECT(user_id,asset_id,retire_at),UPDATE(retire_at) ON asset_graph_sources TO huahuo_api;
