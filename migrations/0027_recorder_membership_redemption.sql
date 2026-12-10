-- Add empty tables. Existing binding and account membership data require no backfill.
CREATE TABLE public.member (
  grant_id uuid PRIMARY KEY,
  user_id uuid NOT NULL,
  source_kind text NOT NULL CHECK (btrim(source_kind) <> ''),
  level_code text NOT NULL CHECK (level_code IN ('pilot_paid', 'pro', 'max')),
  starts_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at > starts_at),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX member_user_created ON public.member (user_id, created_at DESC);

CREATE TABLE public.recorder_redemption_codes (
  device_id text PRIMARY KEY CHECK (device_id ~ '^[0-9A-Z]{10}$'),
  redemption_code text NOT NULL UNIQUE CHECK (redemption_code ~ '^1[0-9A-Z]{10}$'),
  grant_id uuid UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

GRANT SELECT, INSERT ON public.member TO huahuo_api;
GRANT SELECT ON public.recorder_redemption_codes TO huahuo_api;
GRANT UPDATE (grant_id, updated_at) ON public.recorder_redemption_codes TO huahuo_api;
