SELECT 'no_proposed_tags' AS check_name, NOT EXISTS (SELECT FROM public.content_asset_tag_suggestions) AS ok
UNION ALL SELECT 'no_schedule_windows', NOT EXISTS (SELECT FROM public.task_schedule_windows)
UNION ALL SELECT 'only_disabled_seed', NOT EXISTS (SELECT FROM public.task_schedules
  WHERE id <> 'maintenance-check-v1' OR enabled OR interval_seconds <> 3600 OR last_window IS NOT NULL)
UNION ALL SELECT 'old_schedule_work_finished', NOT EXISTS (SELECT FROM public.tasks
  WHERE kind = 'maintenance.check' AND state NOT IN ('succeeded','failed','cancelled'));
