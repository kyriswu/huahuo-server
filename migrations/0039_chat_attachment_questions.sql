-- Existing attachment-only turns have NULL input_text. New turns can carry a question.
ALTER TABLE public.chat_turns
  DROP CONSTRAINT chat_turns_check,
  ADD CONSTRAINT chat_turns_input_check CHECK (
    (input_type = 'text' AND input_text IS NOT NULL AND resource_id IS NULL) OR
    (input_type IN ('image', 'file') AND resource_id IS NOT NULL)
  );
