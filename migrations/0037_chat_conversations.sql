CREATE TABLE public.chat_conversations (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL,
  title text NOT NULL,
  next_turn integer NOT NULL DEFAULT 1 CHECK (next_turn > 0),
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
CREATE INDEX chat_conversations_history ON public.chat_conversations (user_id, updated_at DESC, id DESC);

-- Each turn owns one user message and at most one completed assistant reply.
-- The task ID is also the public run ID. Conversation ID maps directly to the Agent thread.
CREATE TABLE public.chat_turns (
  run_id uuid PRIMARY KEY,
  conversation_id uuid NOT NULL,
  user_id uuid NOT NULL,
  message_id uuid NOT NULL UNIQUE,
  assistant_id uuid NOT NULL UNIQUE,
  turn_no integer NOT NULL CHECK (turn_no > 0),
  session_id uuid NOT NULL,
  auth_method text NOT NULL CHECK (auth_method IN ('cookie','bearer')),
  input_type text NOT NULL CHECK (input_type IN ('text','image','file')),
  input_text text,
  resource_id uuid,
  file_name text,
  material_text text,
  material_error text,
  answer text,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE (conversation_id, turn_no),
  CHECK ((input_type='text' AND input_text IS NOT NULL AND resource_id IS NULL) OR
         (input_type<>'text' AND input_text IS NULL AND resource_id IS NOT NULL))
);
CREATE INDEX chat_turn_resources ON public.chat_turns (resource_id) WHERE resource_id IS NOT NULL;
CREATE TABLE public.chat_reply_chunks (
  run_id uuid NOT NULL,
  sequence integer NOT NULL CHECK (sequence > 0),
  text text NOT NULL,
  PRIMARY KEY (run_id, sequence)
);
GRANT SELECT, INSERT, UPDATE ON public.chat_conversations TO huahuo_api;
GRANT SELECT, INSERT ON public.chat_turns TO huahuo_api;
GRANT SELECT ON public.chat_reply_chunks TO huahuo_api;
GRANT SELECT, UPDATE (material_text, material_error, answer) ON public.chat_turns TO huahuo_worker;
GRANT SELECT, INSERT ON public.chat_reply_chunks TO huahuo_worker;

ALTER TABLE public.tasks DROP CONSTRAINT tasks_check;

ALTER TABLE public.tasks ADD CONSTRAINT tasks_check CHECK (
    (user_id IS NULL AND workspace_id IS NULL AND kind IN ('maintenance.check', 'processing.node-start')) OR
    (user_id IS NOT NULL AND CASE
      WHEN kind = 'content-asset.insight' THEN workspace_id IS NULL AND external_reference IS NOT NULL
      WHEN kind IN ('content-asset.tag-extract', 'kb.content-asset-index', 'kb.content-asset-cleanup',
                    'content-asset.transcribe', 'content-asset.recording-outline', 'content-asset.link-extract',
                    'content-asset.link-outline', 'content-asset.prepare-video-audio',
                    'content-asset.initial-outline', 'content-asset.extract-original', 'voiceprint.enroll',
                    'basic-positioning.analyze', 'chat.reply')
        THEN workspace_id IS NULL
      ELSE workspace_id IS NOT NULL OR kind = 'storage.delete'
    END)
);
