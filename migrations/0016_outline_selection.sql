-- Existing outlines have unknown provenance. Leave the selection empty.
-- Reads use the existing primary keys of content_assets and ai_template_runs.
ALTER TABLE public.content_assets ADD COLUMN selected_outline_run_id uuid;
