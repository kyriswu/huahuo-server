-- Keep the basis with the unit price. A receipt created before this migration
-- has no reliable historical provenance, so leave that value NULL.
ALTER TABLE public.provider_calls
  ADD COLUMN price_basis text CHECK (price_basis IN ('published', 'observed', 'reference', 'manual'));
