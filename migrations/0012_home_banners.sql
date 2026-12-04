CREATE TABLE public.home_banners (
  id uuid PRIMARY KEY,
  img_url text NOT NULL CHECK (char_length(img_url) BETWEEN 1 AND 4096 AND img_url LIKE 'https://%'),
  title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 120),
  type text NOT NULL CHECK (type IN ('scheme', 'h5')),
  url text NOT NULL CHECK (char_length(url) BETWEEN 1 AND 4096 AND
    ((type = 'scheme' AND url LIKE 'huahuoai://%') OR (type = 'h5' AND url LIKE 'https://%'))),
  sort_order integer NOT NULL CHECK (sort_order >= 0),
  enabled boolean NOT NULL DEFAULT false,
  revision integer NOT NULL DEFAULT 1 CHECK (revision > 0)
);

CREATE INDEX home_banners_published_order ON public.home_banners (sort_order, id) WHERE enabled;
GRANT SELECT ON public.home_banners TO huahuo_api;
GRANT SELECT, INSERT, UPDATE ON public.home_banners TO huahuo_admin;
