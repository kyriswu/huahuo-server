SELECT 'legacy_banners_empty' AS check_name, NOT EXISTS (SELECT 1 FROM public.home_banners) AS ok;
