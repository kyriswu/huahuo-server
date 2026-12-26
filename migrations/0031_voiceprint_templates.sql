-- PostgreSQL publishes template identities. The embedding remains in Milvus.
CREATE TABLE public.voiceprint_templates (
    template_id uuid PRIMARY KEY,
    user_id uuid NOT NULL,
    person_id varchar(128) NOT NULL,
    model_id varchar(256),
    state text NOT NULL CHECK (state IN ('pending', 'active', 'retired')),
    cleanup_after timestamptz,
    CHECK ((state = 'active') = (cleanup_after IS NULL)),
    CHECK (state <> 'active' OR model_id IS NOT NULL)
);

CREATE UNIQUE INDEX voiceprint_active_person_model
    ON public.voiceprint_templates (user_id, person_id, model_id) WHERE state = 'active';
CREATE INDEX voiceprint_user_person ON public.voiceprint_templates (user_id, person_id);
CREATE INDEX voiceprint_cleanup_due ON public.voiceprint_templates (cleanup_after, template_id)
    WHERE cleanup_after IS NOT NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.voiceprint_templates TO huahuo_api;
GRANT SELECT, DELETE ON public.voiceprint_templates TO huahuo_worker;
GRANT UPDATE (state) ON public.voiceprint_templates TO huahuo_worker;

ALTER TABLE public.funasr_jobs ADD COLUMN speaker_links jsonb;
