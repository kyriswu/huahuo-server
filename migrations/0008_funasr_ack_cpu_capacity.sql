-- The next successful CPU probe populates capacity. Existing workers can
-- continue reading and writing their columns during an upgrade.
ALTER TABLE public.funasr_ack_node_pools ADD COLUMN max_concurrency integer CHECK (max_concurrency > 0);

-- New submissions retain their exact callback URL for idempotent replay.
ALTER TABLE public.funasr_jobs ADD COLUMN callback_url text;
