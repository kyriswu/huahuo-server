-- Previous recommendations keep their existing solid-line behavior until a new adoption replaces them.
ALTER TABLE asset_graph_recommendations ADD COLUMN display_priority smallint NOT NULL DEFAULT 2
  CHECK (display_priority BETWEEN 1 AND 3);

-- The source primary key covers its at most five outgoing recommendations.
-- Incoming recommendations can be numerous; seek by priority and neighbor ID.
CREATE INDEX asset_graph_recommendations_reverse_priority
  ON asset_graph_recommendations(user_id,dst,display_priority,src);
