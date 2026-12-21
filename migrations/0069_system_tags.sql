-- Global three-level dictionary. Existing asset tags and their owners are unchanged.
CREATE TABLE public.system_tags (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  parent_id uuid,
  code text NOT NULL UNIQUE CHECK (code ~ '^[A-Za-z][A-Za-z0-9_-]{0,63}$' AND lower(code) <> 'other'),
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 80 AND name !~ '(^[[:space:]]|[[:space:]]$)'),
  description text CHECK (length(description) <= 500),
  display jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(display) = 'object'),
  sort_order integer NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK (parent_id IS DISTINCT FROM id),
  UNIQUE NULLS NOT DISTINCT (parent_id, name)
);
CREATE INDEX system_tags_parent_order_idx ON public.system_tags(parent_id, sort_order, id);
COMMENT ON COLUMN public.system_tags.parent_id IS '一级为空，二级和三级保存直接上级 ID。写入事务校验整条路径及层级。';
GRANT SELECT, INSERT ON public.system_tags TO huahuo_admin;
