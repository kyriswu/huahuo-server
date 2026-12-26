-- Remove only the original, disabled schedule when there are no windows or other plans.
LOCK TABLE public.task_schedules, public.task_schedule_windows IN SHARE ROW EXCLUSIVE MODE;
DO $check$
BEGIN
  IF EXISTS (SELECT FROM public.task_schedule_windows)
    OR EXISTS (SELECT FROM public.task_schedules
      WHERE id <> 'maintenance-check-v1' OR enabled OR interval_seconds <> 3600 OR last_window IS NOT NULL)
    OR EXISTS (SELECT FROM public.tasks WHERE kind = 'maintenance.check'
      AND state NOT IN ('succeeded','failed','cancelled')) THEN
    RAISE EXCEPTION 'RETIRED_SCHEDULE_IN_USE';
  END IF;
END;
$check$;
DELETE FROM public.task_schedules WHERE id = 'maintenance-check-v1'
  AND NOT enabled AND interval_seconds = 3600 AND last_window IS NULL;
