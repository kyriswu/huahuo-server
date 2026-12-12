ALTER TABLE public.chat_conversations
  ADD COLUMN title_edited boolean NOT NULL DEFAULT false,
  ADD COLUMN deleted_at timestamptz,
  ADD COLUMN agent_contacted boolean NOT NULL DEFAULT false,
  ADD COLUMN agent_inflight uuid;

-- Carry forward dispatches made before the history-management worker was installed.
UPDATE public.chat_conversations c SET agent_contacted=true
WHERE EXISTS (SELECT 1 FROM public.chat_turns m JOIN public.tasks t ON t.id=m.run_id
  WHERE m.conversation_id=c.id AND (m.answer IS NOT NULL OR t.external_reference LIKE 'huox:%'));
UPDATE public.chat_conversations c SET agent_inflight=m.run_id
FROM public.chat_turns m JOIN public.tasks t ON t.id=m.run_id
WHERE c.id=m.conversation_id AND t.external_reference LIKE 'huox:%' AND t.external_state<>'none'
  AND t.state NOT IN ('failed','cancelled','succeeded');

DROP INDEX public.chat_conversations_history;
CREATE INDEX chat_conversations_history ON public.chat_conversations (user_id,updated_at DESC,id DESC) WHERE deleted_at IS NULL;

CREATE TABLE public.chat_conversation_deletions (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL,
  session_id uuid,
  auth_method text CHECK (auth_method IN ('bearer','cookie')),
  cleanup_after timestamptz DEFAULT now(),
  cleaned_at timestamptz,
  cleanup_error text
);
CREATE INDEX chat_conversation_cleanup_due ON public.chat_conversation_deletions (cleanup_after,id) WHERE cleanup_after IS NOT NULL;
CREATE INDEX chat_conversation_receipt_expiry ON public.chat_conversation_deletions (cleaned_at) WHERE cleaned_at IS NOT NULL;
GRANT SELECT,INSERT ON public.chat_conversation_deletions TO huahuo_api;
GRANT SELECT,DELETE,UPDATE (cleanup_after,cleaned_at,cleanup_error,session_id,auth_method) ON public.chat_conversation_deletions TO huahuo_worker;
GRANT SELECT (id, cleanup_after, cleaned_at) ON public.chat_conversation_deletions TO huahuo_scheduler;
GRANT SELECT, DELETE, UPDATE (agent_contacted,agent_inflight) ON public.chat_conversations TO huahuo_worker;
GRANT DELETE ON public.chat_turns,public.chat_reply_chunks,public.document_parse_callbacks,public.resource_refs TO huahuo_worker;
GRANT INSERT ON public.storage_jobs TO huahuo_worker;
GRANT UPDATE (status) ON public.task_outbox TO huahuo_worker;
