-- New evidence is optional for previously prepared graph sources.
ALTER TABLE asset_graph_sources ADD COLUMN evidence text
  CHECK(evidence IS NULL OR char_length(evidence) BETWEEN 2 AND 120);

CREATE TABLE asset_graph_fragments (
  user_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  fragment text NOT NULL CHECK(char_length(fragment) BETWEEN 2 AND 48),
  PRIMARY KEY(user_id,asset_id,fragment)
);
CREATE INDEX asset_graph_fragments_lookup ON asset_graph_fragments(user_id,fragment,asset_id);
GRANT SELECT, INSERT, DELETE ON asset_graph_fragments TO huahuo_worker;
