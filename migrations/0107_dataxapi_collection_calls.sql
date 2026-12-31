-- DataXAPI uses /v1/ paths. Retain the /api/ boundary for the original providers.
ALTER TABLE public.provider_calls
  DROP CONSTRAINT provider_calls_provider_check,
  DROP CONSTRAINT provider_calls_path_check,
  ADD CONSTRAINT provider_calls_provider_check CHECK (provider IN ('tikhub','justone','dataxapi')),
  ADD CONSTRAINT provider_calls_path_check CHECK (
    (provider = 'dataxapi' AND path ~ '^/v1/[a-z0-9_/-]+$') OR
    (provider <> 'dataxapi' AND path ~ '^/api/[a-z0-9_/-]+$')
  );
