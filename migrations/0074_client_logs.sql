ALTER TABLE public.admin_users ADD COLUMN can_read_client_logs boolean NOT NULL DEFAULT false;

CREATE TABLE public.client_logs (
    log_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    resource_id uuid NOT NULL UNIQUE,
    user_id uuid NOT NULL,
    log_date date NOT NULL,
    uploaded_at timestamptz NOT NULL,
    file_name text NOT NULL,
    size_bytes bigint NOT NULL CHECK (size_bytes > 0),
    storage_bucket text NOT NULL,
    object_version text NOT NULL,
    expires_at timestamptz NOT NULL,
    cleanup_after timestamptz NOT NULL
);
CREATE INDEX client_logs_recent ON public.client_logs (uploaded_at DESC, log_id DESC);
CREATE INDEX client_logs_user_date ON public.client_logs (user_id, log_date, uploaded_at DESC);
CREATE INDEX client_logs_cleanup ON public.client_logs (cleanup_after, log_id);

GRANT SELECT, INSERT ON public.client_logs TO huahuo_api;
GRANT SELECT ON public.client_logs TO huahuo_admin;
GRANT SELECT, DELETE, UPDATE (cleanup_after) ON public.client_logs TO huahuo_worker;

-- Upload control and receipt cleanup share one ownership lookup. Only ordinary
-- resources participate in asset references, playback and account quota.
CREATE VIEW public.storage_upload_claims WITH (security_invoker = true) AS
    SELECT resource_id, user_id, file_name, mime_type, size_bytes, sha256, status,
           storage_driver, storage_bucket FROM public.resources
    UNION ALL
    SELECT resource_id, user_id, file_name, 'application/zip', size_bytes, NULL,
           'ready', 'aliyun-oss', storage_bucket FROM public.client_logs;
GRANT SELECT ON public.storage_upload_claims TO huahuo_api, huahuo_worker;
