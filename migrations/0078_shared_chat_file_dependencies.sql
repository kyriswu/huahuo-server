-- Legacy single-file chat turns join the same pre-generation dependency
-- mechanism as native Agent turns. Earlier rows with empty dependencies
-- and the existing native Agent request constraints remain valid.
ALTER TABLE public.chat_turns DROP CONSTRAINT chat_turns_agent_request_check;
ALTER TABLE public.chat_turns ADD CONSTRAINT chat_turns_agent_request_check CHECK (
  (agent_request IS NULL AND agent_claimed_at IS NULL AND (
    cardinality(attachment_task_ids)=0 OR
    (input_type='file' AND cardinality(attachment_task_ids)=1)
  )) OR
  (agent_request IS NOT NULL AND input_type='text' AND message_id=run_id
    AND jsonb_typeof(agent_request)='object' AND cardinality(attachment_task_ids)<=9)
);
