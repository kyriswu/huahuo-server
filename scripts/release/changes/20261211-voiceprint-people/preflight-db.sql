SELECT 'voiceprint_previous_schema' AS check_name,
  to_regclass('public.voiceprint_templates') IS NOT NULL
  AND to_regclass('public.voiceprint_people') IS NULL
  AND NOT EXISTS (SELECT 1 FROM pg_attribute WHERE attrelid='public.account_memberships'::regclass
    AND attname='voiceprint_enabled' AND NOT attisdropped) AS ok
UNION ALL
SELECT 'voiceprint_no_previous_enrollments',
  NOT EXISTS (SELECT 1 FROM public.tasks WHERE kind='voiceprint.enroll')
