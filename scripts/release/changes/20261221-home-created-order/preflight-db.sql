SELECT 'app_events_0072_baseline' AS check_name,
  (SELECT max(version) FROM public.schema_migrations)=72
  AND to_regclass('public.content_assets_kind_recent') IS NULL AS ok
UNION ALL
SELECT 'old_insight_tasks_settled',
  NOT EXISTS (SELECT 1 FROM public.tasks
    WHERE kind='content-asset.insight' AND state NOT IN ('succeeded','failed','cancelled'));
