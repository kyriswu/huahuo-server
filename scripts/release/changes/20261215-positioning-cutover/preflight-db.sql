SELECT 'positioning_bounded_copy' AS check_name,
  count(*) <= 1000 AND coalesce(sum(pg_column_size(result)),0) <= 16777216 AS ok
FROM (SELECT result FROM public.basic_positioning_analyses WHERE is_active LIMIT 1001) AS reports;
