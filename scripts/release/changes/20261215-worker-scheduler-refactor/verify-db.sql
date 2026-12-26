WITH expected(check_name, table_oid, index_oid, requires_unique) AS (
  VALUES
    ('task_outbox_active_intent_unique', 'public.task_outbox'::regclass,
      to_regclass('public.task_one_pending_delivery'), true),
    ('task_outbox_due_lookup', 'public.task_outbox'::regclass,
      to_regclass('public.outbox_due'), false),
    ('task_lease_recovery_lookup', 'public.tasks'::regclass,
      to_regclass('public.tasks_recovery'), false)
)
SELECT expected.check_name, EXISTS (
  SELECT 1
  FROM pg_index AS existing
  WHERE existing.indrelid = expected.table_oid
    AND existing.indexrelid = expected.index_oid
    AND existing.indisvalid AND existing.indisready
    AND (NOT expected.requires_unique OR existing.indisunique)
) AS ok
FROM expected;
