-- Rates apply to new calls only. Prices and the budget exchange rate are
-- copied into the call before dispatch so later changes cannot reprice it.
CREATE TABLE public.provider_call_rates (
  path text PRIMARY KEY,
  unit_price numeric(12,6) NOT NULL CHECK (unit_price BETWEEN 0 AND 999999.999999),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0)
);
GRANT SELECT ON public.provider_call_rates TO huahuo_worker, huahuo_admin;
GRANT INSERT, UPDATE (unit_price, revision) ON public.provider_call_rates TO huahuo_admin;

CREATE TABLE public.provider_calls (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  module text NOT NULL CHECK (module = 'collection'),
  provider text NOT NULL CHECK (provider IN ('tikhub','justone')),
  platform text NOT NULL CHECK (platform IN ('douyin','xiaohongshu','bilibili')),
  capability text NOT NULL CHECK (capability IN ('search','detail','media')),
  label text NOT NULL,
  method text NOT NULL CHECK (method IN ('GET','POST')),
  path text NOT NULL CHECK (path ~ '^/api/[a-z0-9_/-]+$'),
  topic_id uuid,
  topic_name text,
  article_id bigint,
  page integer,
  reason text NOT NULL CHECK (reason IN ('regular','retry','refresh','fallback')),
  currency text NOT NULL CHECK (currency IN ('USD','CNY')),
  unit_price numeric(12,6) CHECK (unit_price BETWEEN 0 AND 999999.999999),
  cny_rate numeric(12,6) NOT NULL CHECK (cny_rate > 0),
  http_status smallint CHECK (http_status BETWEEN 100 AND 599),
  vendor_code integer,
  elapsed_ms integer CHECK (elapsed_ms >= 0),
  outcome text NOT NULL DEFAULT 'pending' CHECK (outcome IN ('pending','success','failed','restricted','cancelled')),
  billing text NOT NULL DEFAULT 'unknown' CHECK (billing IN ('billable','free','unknown'))
);
CREATE INDEX provider_calls_time_idx ON public.provider_calls (started_at DESC, id DESC);
CREATE INDEX provider_calls_path_time_idx ON public.provider_calls (path, started_at DESC, id DESC);
CREATE INDEX provider_calls_topic_time_idx ON public.provider_calls (topic_id, started_at DESC, id DESC);
CREATE INDEX provider_calls_article_idx ON public.provider_calls (article_id);
GRANT SELECT ON public.provider_calls TO huahuo_admin;
GRANT INSERT, DELETE, SELECT (id, started_at, outcome),
  UPDATE (http_status, vendor_code, elapsed_ms, outcome, billing) ON public.provider_calls TO huahuo_worker;
