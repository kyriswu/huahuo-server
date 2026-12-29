SELECT 'provider_singletons' AS check_name,
  (SELECT count(*)=1 FROM public.collection_config WHERE singleton)
  AND (SELECT count(*)=1 FROM public.runtime_configuration WHERE singleton) AS ok
UNION ALL
SELECT 'provider_route_sources',
  NOT EXISTS (
    SELECT FROM public.collection_config c CROSS JOIN public.runtime_configuration r
      CROSS JOIN unnest(ARRAY['xiaohongshu','douyin','bilibili']) AS source(platform)
    WHERE c.singleton AND r.singleton AND (
      jsonb_typeof(c.platforms->platform) IS DISTINCT FROM 'object'
      OR r."values" ? ('collectionProvider.' || platform)
      OR (c.platforms->platform ? 'providers'
          AND jsonb_typeof(c.platforms->platform->'providers') IS DISTINCT FROM 'object')
    )
  )
