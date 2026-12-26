ALTER TABLE public.chat_conversations
  ADD COLUMN summary text,
  ADD COLUMN summary_message_at timestamptz,
  ADD CONSTRAINT chat_conversations_summary_check CHECK (
    (summary IS NULL) = (summary_message_at IS NULL)
    AND (summary IS NULL OR length(summary) BETWEEN 1 AND 500)
  );
