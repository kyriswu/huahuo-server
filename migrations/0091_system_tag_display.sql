-- Reuse the existing JSONB column. No data rewrite or changes to older clients.
GRANT UPDATE (display) ON public.system_tags TO huahuo_admin;
GRANT SELECT (display) ON public.system_tags TO huahuo_api;
