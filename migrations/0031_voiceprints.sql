ALTER TABLE public.account_memberships
  ADD COLUMN voiceprint_enabled boolean NOT NULL DEFAULT false;

CREATE TABLE public.voiceprints (
  person_id uuid PRIMARY KEY,
  user_id uuid NOT NULL,
  is_self boolean NOT NULL,
  display_name text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 128),
  version bigint NOT NULL DEFAULT 1 CHECK (version > 0),
  model_id text NOT NULL,
  template_ciphertext bytea NOT NULL,
  key_version text NOT NULL,
  consent_version text NOT NULL,
  consented_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX voiceprints_owner ON public.voiceprints (user_id, created_at, person_id);
CREATE UNIQUE INDEX voiceprints_one_self ON public.voiceprints (user_id) WHERE is_self;

GRANT SELECT (person_id, user_id, is_self, display_name, version, created_at), DELETE
  ON public.voiceprints TO huahuo_api;
GRANT UPDATE (display_name, version, updated_at) ON public.voiceprints TO huahuo_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.voiceprints TO huahuo_worker;

-- The maintenance Worker removes spent samples using the existing storage delete queue.
GRANT DELETE ON public.resource_refs TO huahuo_worker;
GRANT INSERT ON public.storage_jobs TO huahuo_worker;

-- Enrollment belongs to an account and follows the existing account-task scope rule.
ALTER TABLE public.tasks DROP CONSTRAINT tasks_check;
ALTER TABLE public.tasks ADD CONSTRAINT tasks_check CHECK (
    (user_id IS NULL AND workspace_id IS NULL AND kind IN ('maintenance.check', 'processing.node-start')) OR
    (user_id IS NOT NULL AND CASE
      WHEN kind = 'content-asset.insight' THEN workspace_id IS NULL AND external_reference IS NOT NULL
      WHEN kind IN ('content-asset.tag-extract', 'kb.content-asset-index', 'kb.content-asset-cleanup',
                    'content-asset.transcribe', 'content-asset.recording-outline', 'content-asset.link-extract',
                    'content-asset.link-outline', 'content-asset.prepare-video-audio',
                    'content-asset.initial-outline', 'content-asset.extract-original', 'voiceprint.enroll')
        THEN workspace_id IS NULL
      ELSE workspace_id IS NOT NULL OR kind = 'storage.delete'
    END)
);
