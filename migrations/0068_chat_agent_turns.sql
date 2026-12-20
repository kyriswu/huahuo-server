-- A submitted HuoX turn uses the existing conversation, task and outbox.
-- The prompt is input_text; this JSON only records the original material pointers.
ALTER TABLE public.chat_turns
  ADD COLUMN agent_request jsonb,
  ADD COLUMN attachment_task_ids uuid[] NOT NULL DEFAULT '{}',
  ADD COLUMN agent_claimed_at timestamptz,
  ADD CONSTRAINT chat_turns_agent_request_check CHECK (
    (agent_request IS NULL AND cardinality(attachment_task_ids)=0 AND agent_claimed_at IS NULL) OR
    (agent_request IS NOT NULL AND input_type='text' AND message_id=run_id
      AND jsonb_typeof(agent_request)='object' AND cardinality(attachment_task_ids)<=9)
  );
CREATE INDEX chat_turns_attachment_dependencies ON public.chat_turns
  USING gin (attachment_task_ids) WHERE cardinality(attachment_task_ids)>0;
GRANT SELECT (run_id,user_id,attachment_task_ids) ON public.chat_turns TO huahuo_scheduler;
GRANT UPDATE (agent_claimed_at) ON public.chat_turns TO huahuo_api;

-- Old task kinds retain exactly their previous admission rules.
ALTER TABLE public.tasks DROP CONSTRAINT tasks_check;
ALTER TABLE public.tasks ADD CONSTRAINT tasks_check CHECK (
    (user_id IS NULL AND workspace_id IS NULL AND kind IN ('maintenance.check', 'processing.node-start')) OR
    (user_id IS NOT NULL AND CASE
      WHEN kind = 'content-asset.insight' THEN workspace_id IS NULL AND external_reference IS NOT NULL
      WHEN kind IN ('content-asset.tag-extract', 'kb.content-asset-index', 'kb.content-asset-cleanup',
                    'content-asset.transcribe', 'content-asset.recording-outline', 'content-asset.link-extract',
                    'content-asset.link-outline', 'content-asset.prepare-video-audio',
                    'content-asset.initial-outline', 'content-asset.extract-original', 'voiceprint.enroll',
                    'basic-positioning.analyze', 'chat.reply', 'chat.prepare-attachment', 'file-document.parse',
                    'chat.agent-reply')
        THEN workspace_id IS NULL
      WHEN kind = 'voiceprint.match-transcript' THEN workspace_id IS NULL AND queue = 'voiceprint' AND external_reference IS NOT NULL
      ELSE workspace_id IS NOT NULL OR kind = 'storage.delete'
    END)
);
