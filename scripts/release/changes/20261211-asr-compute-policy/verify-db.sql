SELECT 'asr_runtime_policy' AS check_name,
       EXISTS (SELECT 1 FROM public.runtime_configuration WHERE singleton AND revision > 0
         AND (NOT ("values" ? 'asr.computePolicy') OR "values"->>'asr.computePolicy' IN ('gpu-first','ack-cpu'))) AS ok
UNION ALL
SELECT 'asr_assignment_sources' AS check_name,
       to_regclass('public.funasr_jobs') IS NOT NULL AND to_regclass('public.funasr_allocations') IS NOT NULL
       AND to_regclass('public.task_inputs') IS NOT NULL AS ok;
