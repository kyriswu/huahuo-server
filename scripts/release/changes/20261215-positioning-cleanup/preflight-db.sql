SELECT 'positioning_cleanup_bounded' AS check_name,
  (SELECT count(*) <= 1000 AND coalesce(sum(pg_column_size(result)),0) <= 16777216
    FROM (SELECT result FROM public.basic_positioning_analyses LIMIT 1001) AS reports)
  AND (SELECT count(*) <= 1000 FROM (SELECT 1 FROM public.user_digital_twins LIMIT 1001) AS twins) AS ok;
