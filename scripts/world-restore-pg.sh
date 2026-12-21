#!/bin/bash
# Self-contained rehearsal. No configurable database, dump path, host mount or port.
set -euo pipefail
cd "$(dirname "$0")/.."
[[ $# == 0 ]] || { echo 'Usage: bash scripts/world-restore-pg.sh' >&2; exit 2; }
endpoint=$(docker context inspect --format '{{.Endpoints.docker.Host}}')
[[ $endpoint == unix://* && ${DOCKER_HOST:-unix://} == unix://* ]] || {
  echo 'Local Docker socket required' >&2
  exit 1
}
{
  cat <<'CONTAINER'
set -euo pipefail
export PATH=/usr/lib/postgresql/17/bin:$PATH PGUSER=postgres PGDATABASE=postgres
cd /tmp
sql() { psql -X -qAt -v ON_ERROR_STOP=1 "$@"; }
start_cluster() {
  export PGHOST="/tmp/$1"
  mkdir "$PGHOST"
  initdb -D "$PGHOST/data" --auth-local=trust --auth-host=reject --no-locale -E UTF8 >/dev/null
  pg_ctl -D "$PGHOST/data" -o "-c listen_addresses='' -k $PGHOST" -l "$PGHOST/server.log" -w start >/dev/null
  sql <<'SQL'
CREATE ROLE huahuo_migrator;
CREATE ROLE huahuo_scheduler;
CREATE ROLE huahuo_worker;
CREATE ROLE huahuo_admin;
CREATE ROLE huahuo_api;
GRANT CREATE ON SCHEMA public TO huahuo_migrator;
SQL
}
stop_cluster() { pg_ctl -D "$PGHOST/data" -m fast -w stop >/dev/null; }
snapshot() {
  sql <<'SQL'
BEGIN READ ONLY;
SELECT to_jsonb(s) FROM world_sources s ORDER BY source_key;
SELECT to_jsonb(i) FROM world_ingest_items i ORDER BY article_id;
SELECT to_jsonb(c) FROM world_counters c ORDER BY counter_key;
SELECT to_jsonb(e) FROM world_changes e ORDER BY cursor_id;
SELECT last_value, is_called FROM world_ingest_items_article_id_seq;
COMMIT;
SQL
}
start_cluster source
sql <<'SQL'
SET ROLE huahuo_migrator;
BEGIN;
CONTAINER
  cat migrations/0069_system_tags.sql migrations/0070_collection_config.sql \
    migrations/0071_merge_collection_config.sql migrations/0072_retire_collection_platforms.sql \
    migrations/0073_collection_bilibili_platform.sql migrations/0074_external_world.sql
  cat <<'CONTAINER'
INSERT INTO world_sources(source_key,platform,enabled,scan_state) VALUES
  ('topic-a','bilibili',false,'{}'), ('topic-b','bilibili',true,'{"next_page":4}');
INSERT INTO world_ingest_items(platform,platform_item_id,source_key,source_keys,source_url)
  SELECT 'bilibili','fixture-'||n,'topic-a','{topic-a,topic-b}','https://example.org/'||n
  FROM generate_series(1,4) n ORDER BY n;
UPDATE world_ingest_items SET next_action='idle' WHERE article_id=1;
UPDATE world_ingest_items SET next_action='index',
  pending_plan='{"stage":"index","build":7,"first":598,"count":6}' WHERE article_id=2;
UPDATE world_ingest_items SET next_action='save',
  pending_plan=jsonb_build_object('stage','save','head',jsonb_build_object('parts_json',
    '[{"part":"subtitle","first_block_id":501,"block_count":2}]'::text)) WHERE article_id=3;
UPDATE world_ingest_items SET next_action='revoke',revoked_at=now() WHERE article_id=4;
INSERT INTO world_changes(cursor_id,article_id,event_kind) VALUES
  (1,1,'article_collected'), (2,1,'content_ready'), (3,2,'article_collected'), (4,2,'content_ready');
UPDATE world_counters SET last_value=CASE counter_key
  WHEN 'block' THEN 502 WHEN 'chunk' THEN 603 WHEN 'build' THEN 7 WHEN 'change' THEN 4 END;
COMMIT;
-- Simulate an allocated identity lost to a rollback. max(article_id) alone is unsafe.
BEGIN;
INSERT INTO world_ingest_items(platform,platform_item_id,source_key,source_url)
  VALUES ('bilibili','rolled-back','topic-b','https://example.org/rolled-back');
ROLLBACK;
SQL
before=$(snapshot)
pg_dump --format=custom --strict-names --file=/tmp/ledger.dump \
  --table=public.world_sources --table=public.world_ingest_items --table=public.world_ingest_items_article_id_seq \
  --table=public.world_counters --table=public.world_changes
stop_cluster

start_cluster restored
pg_restore --single-transaction --exit-on-error --dbname=postgres /tmp/ledger.dump
after=$(snapshot)
[[ $before == "$after" ]] || { echo 'Restored ledger differs from source' >&2; exit 1; }
echo 'PASS pg_dump/pg_restore: all rows and identity state match'
sql <<'SQL'
-- Compare with reservations as well as committed events, before allowing new writes.
DO $$
DECLARE
  limits jsonb;
BEGIN
  WITH reserved AS (
    SELECT 'block' AS key, (p->>'first_block_id')::bigint+(p->>'block_count')::bigint-1 AS last_id
    FROM world_ingest_items, jsonb_array_elements((pending_plan#>>'{head,parts_json}')::jsonb) p
    WHERE pending_plan->>'stage'='save'
    UNION ALL SELECT 'chunk',(pending_plan->>'first')::bigint+(pending_plan->>'count')::bigint-1
      FROM world_ingest_items WHERE pending_plan->>'stage'='index'
    UNION ALL SELECT 'build',(pending_plan->>'build')::bigint
      FROM world_ingest_items WHERE pending_plan->>'stage'='index'
    UNION ALL SELECT 'change',cursor_id FROM world_changes
  )
  SELECT jsonb_object_agg(key,high) INTO limits FROM (
    SELECT key,max(last_id) AS high FROM reserved JOIN world_counters ON counter_key=key
    GROUP BY key HAVING max(last_id)<=min(last_value)
  ) checked;
  IF limits IS DISTINCT FROM '{"block":502,"chunk":603,"build":7,"change":4}'::jsonb
    THEN RAISE EXCEPTION 'Reservation or event exceeds a restored counter'; END IF;
  IF NOT has_table_privilege('huahuo_api','world_changes','SELECT')
    OR has_any_column_privilege('huahuo_api','world_ingest_items','SELECT,UPDATE')
    OR has_column_privilege('huahuo_scheduler','world_ingest_items','pending_plan','SELECT')
    THEN RAISE EXCEPTION 'Restored runtime grants differ'; END IF;
END $$;
BEGIN;
SET LOCAL ROLE huahuo_worker;
DO $$
DECLARE allocated bigint;
BEGIN
  INSERT INTO world_ingest_items(platform,platform_item_id,source_key,source_url)
    VALUES ('bilibili','probe','topic-b','https://example.org/probe') RETURNING article_id INTO allocated;
  IF allocated<>6 THEN RAISE EXCEPTION 'Identity gap reused'; END IF;
END $$;
ROLLBACK;
SQL
echo 'PASS runtime grants, next article 6, block 502, chunk 603, build 7, event cursor 4'

# Simulated verified directory facts only. No search server is queried or repaired.
gaps=$(sql <<'SQL'
BEGIN READ ONLY;
WITH catalog(article_id,complete,withdrawn) AS (
  VALUES (1,true,true),(2,true,false),(3,true,false),(4,true,false)
), expected AS (
  SELECT article_id, unnest(CASE
    WHEN withdrawn THEN ARRAY['withdrawn']
    WHEN revoked_at IS NOT NULL THEN ARRAY['withdrawal_marker']
    WHEN complete THEN ARRAY['article_collected','content_ready']
    ELSE ARRAY['article_collected'] END) AS event_kind
  FROM catalog JOIN world_ingest_items USING (article_id)
)
SELECT article_id,event_kind FROM expected
EXCEPT SELECT article_id,event_kind FROM world_changes
ORDER BY 1,2;
COMMIT;
SQL
)
[[ $gaps == $'1|withdrawn\n3|article_collected\n3|content_ready\n4|withdrawal_marker' ]] || {
  echo 'Unexpected withdrawal or missing-event reconciliation result' >&2
  exit 1
}
echo 'PASS synthetic directory reconciliation: opening reads would be blocked'
echo "$gaps"
stop_cluster
CONTAINER
} | docker run --pull=never --rm -i --network=none --read-only --user postgres \
  --tmpfs /tmp:rw,nosuid,nodev,size=384m --tmpfs /var/lib/postgresql/data:rw,nosuid,nodev,size=1m \
  --entrypoint /bin/bash postgres:17.9-bookworm -s
