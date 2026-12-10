SELECT 'voiceprint_membership_switch' AS check_name, EXISTS (
  SELECT 1 FROM pg_attribute WHERE attrelid='public.account_memberships'::regclass
    AND attname='voiceprint_enabled' AND atttypid='boolean'::regtype AND attnotnull AND atthasdef AND NOT attisdropped
) AS ok
UNION ALL
SELECT 'voiceprint_owner_indexes', EXISTS (
  SELECT 1 FROM pg_index WHERE indrelid='public.voiceprints'::regclass
    AND indexrelid='public.voiceprints_owner'::regclass AND indisvalid
) AND EXISTS (
  SELECT 1 FROM pg_index WHERE indrelid='public.voiceprints'::regclass
    AND indexrelid='public.voiceprints_one_self'::regclass AND indisvalid AND indisunique AND indpred IS NOT NULL
)
UNION ALL
SELECT 'voiceprint_runtime_grants', has_column_privilege('huahuo_api', 'public.voiceprints', 'display_name', 'UPDATE')
  AND NOT has_column_privilege('huahuo_api', 'public.voiceprints', 'template_ciphertext', 'SELECT')
  AND has_column_privilege('huahuo_worker', 'public.voiceprints', 'template_ciphertext', 'INSERT')
  AND has_table_privilege('huahuo_worker', 'public.resource_refs', 'DELETE')
  AND has_table_privilege('huahuo_worker', 'public.storage_jobs', 'INSERT');
