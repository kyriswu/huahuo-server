CREATE TABLE public.app_configs (
  key text PRIMARY KEY CHECK (key ~ '^[a-z][a-z0-9_]{0,63}$'),
  value jsonb NOT NULL CHECK (jsonb_typeof(value) = 'object'),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT ON public.app_configs TO huahuo_api;
GRANT SELECT, INSERT, UPDATE ON public.app_configs TO huahuo_admin;
