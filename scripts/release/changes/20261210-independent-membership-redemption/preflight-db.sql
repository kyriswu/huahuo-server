SELECT 'old_recorder_redemption_codes_empty' AS check_name,
  NOT EXISTS (SELECT 1 FROM public.recorder_redemption_codes) AS ok;
