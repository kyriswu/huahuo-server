SELECT 'link_provider_settings_ready' AS check_name,
       EXISTS (SELECT 1 FROM public.runtime_configuration
               WHERE singleton = true AND revision >= 1 AND jsonb_typeof("values") = 'object') AS ok
