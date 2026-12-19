-- Only retire derived lookup data. Existing asset links remain available.
DROP TABLE asset_graph_fragments, asset_graph_mentions;
ALTER TABLE asset_graph_sources
  DROP COLUMN evidence,
  DROP CONSTRAINT asset_graph_sources_pkey,
  ADD COLUMN index_generation bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ADD COLUMN semantics jsonb CHECK (jsonb_typeof(semantics)='array' AND jsonb_array_length(semantics)<=3),
  ADD COLUMN indexed boolean NOT NULL DEFAULT false,
  ADD COLUMN retire_at timestamptz;
CREATE UNIQUE INDEX asset_graph_current_source ON asset_graph_sources(user_id,asset_id) WHERE retire_at IS NULL;
CREATE INDEX asset_graph_retired_source ON asset_graph_sources(retire_at,index_generation) WHERE retire_at IS NOT NULL;
GRANT USAGE ON SEQUENCE asset_graph_sources_index_generation_seq TO huahuo_worker;
-- Soft deletion can retire a generation without access to its evidence.
GRANT SELECT(user_id,asset_id,retire_at),UPDATE(retire_at) ON asset_graph_sources TO huahuo_api;
