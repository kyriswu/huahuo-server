-- Text and execution snapshots share the same durable SSE sequence.
ALTER TABLE public.chat_reply_chunks ADD COLUMN step jsonb
  CHECK (step IS NULL OR (jsonb_typeof(step) = 'object' AND text = ''));
