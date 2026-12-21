-- Public article ingestion. Preserve 0073 settings and topic selections.
-- No backfill or scheduled work. Seed only the four allocation counters.
CREATE TABLE public.world_sources (
  source_key text PRIMARY KEY CHECK (btrim(source_key) <> ''),
  platform text NOT NULL CHECK (btrim(platform) <> ''),
  enabled boolean NOT NULL DEFAULT false,
  scan_state jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(scan_state) = 'object'),
  next_run_at timestamptz NOT NULL DEFAULT now(),
  lease_token uuid,
  lease_until timestamptz,
  CHECK ((lease_token IS NULL) = (lease_until IS NULL))
);
CREATE INDEX world_sources_due ON public.world_sources(next_run_at, source_key) WHERE enabled;

-- Both 2 * article_id and 2 * article_id + 1 must be exact JavaScript integers.
CREATE TABLE public.world_ingest_items (
  article_id bigint GENERATED ALWAYS AS IDENTITY (MAXVALUE 4503599627370495) PRIMARY KEY
    CHECK (article_id BETWEEN 1 AND 4503599627370495),
  platform text NOT NULL CHECK (btrim(platform) <> ''),
  platform_item_id text NOT NULL CHECK (btrim(platform_item_id) <> ''),
  source_key text NOT NULL CHECK (btrim(source_key) <> ''),
  source_keys text[] NOT NULL DEFAULT '{}' CHECK (
    cardinality(source_keys) = 0 OR (array_ndims(source_keys) = 1 AND array_position(source_keys, NULL) IS NULL)
  ),
  source_url text NOT NULL CHECK (btrim(source_url) <> ''),
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  next_action text NOT NULL DEFAULT 'fetch' CHECK (next_action IN (
    'fetch','save','index','repair','reconcile','revoke','idle','blocked'
  )),
  due_at timestamptz NOT NULL DEFAULT now(),
  lease_token uuid,
  lease_until timestamptz,
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  last_error_code text,
  input_hash text,
  pending_plan jsonb CHECK (jsonb_typeof(pending_plan) = 'object'),
  revoked_at timestamptz,
  UNIQUE (platform, platform_item_id),
  CHECK ((lease_token IS NULL) = (lease_until IS NULL))
);
COMMENT ON COLUMN public.world_ingest_items.source_keys IS '命中过本作品的所有采集来源。source_key 保留首次来源。';
CREATE INDEX world_ingest_ready ON public.world_ingest_items(due_at, article_id)
  WHERE next_action NOT IN ('idle','blocked');
CREATE INDEX world_ingest_source ON public.world_ingest_items(source_key, last_seen_at DESC, article_id);

CREATE TABLE public.world_counters (
  counter_key text PRIMARY KEY CHECK (counter_key IN ('block','chunk','build','change')),
  last_value bigint NOT NULL DEFAULT 0 CHECK (last_value BETWEEN 0 AND 9007199254740991)
);
INSERT INTO public.world_counters (counter_key) VALUES ('block'), ('chunk'), ('build'), ('change');

-- Allocate cursor_id under the 'change' row lock in the transaction appending events.
CREATE TABLE public.world_changes (
  cursor_id bigint PRIMARY KEY CHECK (cursor_id BETWEEN 1 AND 9007199254740991),
  article_id bigint NOT NULL CHECK (article_id BETWEEN 1 AND 4503599627370495),
  event_kind text NOT NULL CHECK (event_kind IN ('article_collected','content_ready','withdrawn')),
  input_hash text,
  committed_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (article_id, event_kind)
);

-- Normalize privileges on new objects even when the target has custom defaults.
REVOKE ALL ON public.world_sources, public.world_ingest_items, public.world_counters, public.world_changes
  FROM PUBLIC, huahuo_api, huahuo_admin, huahuo_scheduler, huahuo_worker;
REVOKE ALL ON SEQUENCE public.world_ingest_items_article_id_seq
  FROM PUBLIC, huahuo_api, huahuo_admin, huahuo_scheduler, huahuo_worker;
GRANT SELECT (singleton, enabled, daily_minutes, platforms, updated_at)
  ON public.collection_config TO huahuo_scheduler, huahuo_worker;
GRANT SELECT ON public.collection_topics TO huahuo_scheduler, huahuo_worker;
GRANT SELECT (id, parent_id, name, enabled) ON public.system_tags TO huahuo_scheduler, huahuo_worker;

GRANT SELECT, UPDATE (enabled, scan_state, next_run_at, lease_token, lease_until)
  ON public.world_sources TO huahuo_scheduler, huahuo_worker;
GRANT INSERT ON public.world_sources TO huahuo_scheduler;
GRANT SELECT (article_id, source_key, source_keys, due_at, next_action, lease_token, lease_until, revoked_at)
  ON public.world_ingest_items TO huahuo_scheduler;
GRANT SELECT, INSERT (platform, platform_item_id, source_key, source_keys, source_url, first_seen_at, last_seen_at),
  UPDATE (source_keys, last_seen_at, next_action, due_at, lease_token, lease_until,
  attempts, last_error_code, input_hash, pending_plan, revoked_at)
  ON public.world_ingest_items TO huahuo_worker;
GRANT SELECT, UPDATE (last_value) ON public.world_counters TO huahuo_worker;
GRANT SELECT, INSERT ON public.world_changes TO huahuo_worker;
GRANT SELECT ON public.world_changes TO huahuo_api;
