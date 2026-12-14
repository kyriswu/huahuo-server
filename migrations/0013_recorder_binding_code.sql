-- Previous bindings have no Bluetooth connection code; retain their ownership and model.
ALTER TABLE public.recorder_bindings
  ADD COLUMN binding_code text CHECK (octet_length(binding_code) BETWEEN 1 AND 256),
  ALTER COLUMN model_code DROP NOT NULL;
