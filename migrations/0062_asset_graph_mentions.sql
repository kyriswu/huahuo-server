-- New graph results are independent of the old vector-derived profiles and edges.
-- The retired tables remain available until the new Worker is accepted.
ALTER TABLE content_events ADD COLUMN graph_outcome text
  CHECK(graph_outcome IN ('completed','empty','superseded','authorization_lost','failed'));
-- The product is still pre-launch. Retire queued work from the previous
-- graph algorithm, without removing content events or business assets.
UPDATE content_events SET graph_due_at=NULL,graph_source=NULL,graph_attempts=0,graph_outcome='superseded'
WHERE graph_due_at IS NOT NULL;
UPDATE asset_graph_accounts SET lease=NULL,lease_until=NULL
WHERE lease IS NOT NULL OR lease_until IS NOT NULL;

CREATE TABLE asset_graph_sources (
  user_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  source_revision uuid NOT NULL,
  part text NOT NULL CHECK(part IN ('outline','raw')),
  outline_run_id uuid,
  photo_identity text,
  recommendations_ready boolean NOT NULL DEFAULT false,
  PRIMARY KEY(user_id,asset_id),
  CHECK((part='outline' AND outline_run_id IS NOT NULL AND photo_identity IS NULL)
    OR (part='raw' AND outline_run_id IS NULL AND photo_identity IS NOT NULL))
);

CREATE TABLE asset_graph_mentions (
  user_id uuid NOT NULL,
  asset_id uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('entity','concept')),
  match_key text NOT NULL CHECK(char_length(match_key) BETWEEN 1 AND 48),
  group_key text NOT NULL CHECK(char_length(group_key) BETWEEN 1 AND 48),
  evidence_start integer NOT NULL CHECK(evidence_start>=0),
  evidence_length integer NOT NULL CHECK(evidence_length BETWEEN 2 AND 120),
  PRIMARY KEY(user_id,asset_id,kind,match_key)
);
CREATE INDEX asset_graph_mentions_lookup ON asset_graph_mentions(user_id,kind,match_key,asset_id);

CREATE TABLE asset_graph_recommendations (
  user_id uuid NOT NULL,
  src uuid NOT NULL,
  dst uuid NOT NULL,
  src_photo text,
  dst_photo text,
  CHECK(src<>dst),
  PRIMARY KEY(user_id,src,dst)
);
CREATE INDEX asset_graph_recommendations_reverse ON asset_graph_recommendations(user_id,dst,src);

GRANT SELECT ON asset_graph_recommendations TO huahuo_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON asset_graph_sources,asset_graph_mentions,asset_graph_recommendations TO huahuo_worker;
