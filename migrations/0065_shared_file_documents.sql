-- Add immutable parsed file documents, shared by asset and chat references.
-- New file versions publish through this metadata and the external document tables.
CREATE TABLE public.file_documents (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL,
  resource_id uuid,
  object_version text,
  task_id uuid UNIQUE,
  summary_markdown text,
  content_sha256 character(64),
  source_length integer CHECK (source_length > 0),
  char_count integer CHECK (char_count > 0),
  word_count integer CHECK (word_count >= 0),
  chunk_count integer CHECK (chunk_count > 0),
  page_count integer CHECK (page_count > 0),
  receipt_until timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((resource_id IS NULL) = (object_version IS NULL)),
  CHECK (
    (summary_markdown IS NULL AND content_sha256 IS NULL AND source_length IS NULL
      AND char_count IS NULL AND word_count IS NULL AND chunk_count IS NULL AND task_id IS NOT NULL)
    OR
    (summary_markdown IS NOT NULL AND content_sha256 IS NOT NULL AND source_length IS NOT NULL
      AND char_count IS NOT NULL AND word_count IS NOT NULL AND chunk_count IS NOT NULL)
  )
);
CREATE UNIQUE INDEX file_documents_resource_version ON public.file_documents(user_id,resource_id,object_version)
  WHERE resource_id IS NOT NULL;
CREATE INDEX file_documents_user_id ON public.file_documents(user_id,id);
CREATE INDEX file_documents_cleanup_age ON public.file_documents(updated_at,id);
GRANT SELECT,INSERT,UPDATE ON public.file_documents TO huahuo_api;
GRANT SELECT,INSERT,UPDATE,DELETE ON public.file_documents TO huahuo_worker;
GRANT SELECT ON public.file_documents TO huahuo_admin,huahuo_scheduler;

ALTER TABLE public.content_asset_parts
  ADD COLUMN file_document_id uuid,
  ADD COLUMN pending_file_document_id uuid,
  ADD CONSTRAINT content_asset_parts_file_document_check CHECK (
    (file_document_id IS NULL OR (part='raw' AND content_markdown=''))
      AND (pending_file_document_id IS NULL OR part='raw')
  );
CREATE INDEX content_asset_parts_file_document ON public.content_asset_parts(file_document_id)
  WHERE file_document_id IS NOT NULL;
CREATE INDEX content_asset_parts_pending_file_document ON public.content_asset_parts(pending_file_document_id)
  WHERE pending_file_document_id IS NOT NULL;

ALTER TABLE public.chat_attachment_contents
  ADD COLUMN file_document_id uuid,
  ADD CONSTRAINT chat_attachment_contents_file_document_check CHECK (file_document_id IS NULL OR content_text IS NULL);
CREATE INDEX chat_attachment_contents_file_document ON public.chat_attachment_contents(file_document_id)
  WHERE file_document_id IS NOT NULL;

ALTER TABLE public.tasks DROP CONSTRAINT tasks_check;
ALTER TABLE public.tasks ADD CONSTRAINT tasks_check CHECK (
    (user_id IS NULL AND workspace_id IS NULL AND kind IN ('maintenance.check', 'processing.node-start')) OR
    (user_id IS NOT NULL AND CASE
      WHEN kind = 'content-asset.insight' THEN workspace_id IS NULL AND external_reference IS NOT NULL
      WHEN kind IN ('content-asset.tag-extract', 'kb.content-asset-index', 'kb.content-asset-cleanup',
                    'content-asset.transcribe', 'content-asset.recording-outline', 'content-asset.link-extract',
                    'content-asset.link-outline', 'content-asset.prepare-video-audio',
                    'content-asset.initial-outline', 'content-asset.extract-original', 'voiceprint.enroll',
                    'basic-positioning.analyze', 'chat.reply', 'chat.prepare-attachment', 'file-document.parse')
        THEN workspace_id IS NULL
      WHEN kind = 'voiceprint.match-transcript' THEN workspace_id IS NULL AND queue = 'voiceprint' AND external_reference IS NOT NULL
      ELSE workspace_id IS NOT NULL OR kind = 'storage.delete'
    END)
);
