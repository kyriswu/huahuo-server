ALTER TABLE public.app_configs
  DROP CONSTRAINT app_configs_key_check,
  DROP CONSTRAINT app_configs_value_check,
  ADD COLUMN label text CHECK (char_length(label) BETWEEN 1 AND 120),
  ADD COLUMN published boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT app_configs_key_check CHECK (key ~ '^[A-Za-z][A-Za-z0-9_-]{0,63}$'),
  ADD CONSTRAINT app_configs_published_key_check CHECK (NOT published OR key NOT IN
    ('constructor', 'prototype', 'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable',
     'toLocaleString', 'toString', 'valueOf'));

-- The previous API exposed just these string fields for its sole registered group.
WITH old_contact AS MATERIALIZED (
  SELECT c.value, c.revision, c.updated_at, (
    SELECT coalesce(jsonb_object_agg(field.key, field.value), '{}'::jsonb)
    FROM jsonb_each(c.value) AS field
    WHERE field.key IN ('wechatUrl', 'wechatId', 'email', 'qrCodeUrl')
      AND jsonb_typeof(field.value) = 'string'
  ) AS visible
  FROM public.app_configs AS c WHERE c.key = 'support_contact'
), renamed AS (
  UPDATE public.app_configs AS c SET key = 'supportContact', published = true
  FROM old_contact WHERE c.key = 'support_contact' AND old_contact.value = old_contact.visible
)
-- If the row carried additional data, keep the entire original unpublished and
-- give the formerly public projection its existing API key, revision and timestamp.
INSERT INTO public.app_configs (key, value, revision, updated_at, published)
SELECT 'supportContact', visible, revision, updated_at, true FROM old_contact WHERE value <> visible;
