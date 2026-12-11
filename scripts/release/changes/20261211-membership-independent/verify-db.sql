WITH expected(relation_name, index_name) AS (
  VALUES ('account_memberships', 'account_memberships_user_id_key'),
         ('redemption_codes', 'redemption_codes_pkey'),
         ('membership_grants', 'membership_grants_pkey')
)
SELECT 'membership_lookup_indexes' AS check_name, NOT EXISTS (
  SELECT 1 FROM expected e WHERE NOT EXISTS (
    SELECT 1 FROM pg_index i
    WHERE i.indrelid = to_regclass('public.' || e.relation_name)
      AND i.indexrelid = to_regclass('public.' || e.index_name)
      AND i.indisvalid AND i.indisunique
  )
) AS ok
UNION ALL
SELECT 'membership_grant_days', EXISTS (
  SELECT 1 FROM pg_attribute WHERE attrelid = 'public.redemption_codes'::regclass
    AND attname = 'grant_days' AND atttypid = 'integer'::regtype AND attnotnull AND NOT attisdropped
);
