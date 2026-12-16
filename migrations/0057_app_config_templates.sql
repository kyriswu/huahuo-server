CREATE TABLE public.app_config_templates (
  id uuid PRIMARY KEY,
  code text NOT NULL UNIQUE,
  name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  definition jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object'),
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.app_configs
  ADD COLUMN template_id uuid,
  ADD COLUMN access_scope text NOT NULL DEFAULT 'public'
    CHECK (access_scope IN ('public', 'authenticated'));
CREATE INDEX app_configs_template ON public.app_configs(template_id) WHERE template_id IS NOT NULL;

CREATE TABLE public.app_config_items (
  id uuid PRIMARY KEY,
  config_key text NOT NULL,
  data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object'),
  sort_order integer NOT NULL CHECK (sort_order >= 0),
  enabled boolean NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX app_config_items_order ON public.app_config_items(config_key, sort_order, id);

GRANT SELECT, INSERT, UPDATE, DELETE ON public.app_config_templates, public.app_config_items TO huahuo_admin;
