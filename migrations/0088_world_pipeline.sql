-- Additive routing hint for mixed image/video feeds. Existing video-only sources
-- are recognized by platform; no article backfill or queue reset is required.
ALTER TABLE public.world_ingest_items ADD COLUMN asr_required boolean NOT NULL DEFAULT false;
GRANT SELECT (platform,asr_required) ON public.world_ingest_items TO huahuo_scheduler;
GRANT UPDATE (asr_required) ON public.world_ingest_items TO huahuo_worker;

-- Shared across replicas. One row per failing platform/search adapter or ASR pool.
CREATE TABLE public.world_provider_backoff (
  route text PRIMARY KEY,
  failures integer NOT NULL CHECK (failures > 0),
  retry_at timestamptz NOT NULL,
  failed_at timestamptz NOT NULL
);
REVOKE ALL ON public.world_provider_backoff FROM PUBLIC,huahuo_api,huahuo_admin,huahuo_scheduler,huahuo_worker;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.world_provider_backoff TO huahuo_worker;
GRANT SELECT ON public.world_provider_backoff TO huahuo_scheduler;
