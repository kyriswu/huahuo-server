SELECT 'positioning_not_installed' AS check_name,
  to_regclass('public.basic_positioning_questionnaires') IS NULL
  AND to_regclass('public.basic_positioning_questionnaire_versions') IS NULL
  AND to_regclass('public.basic_positioning_analyses') IS NULL AS ok
