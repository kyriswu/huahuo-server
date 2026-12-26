SELECT 'voiceprint_membership_worker_read' AS check_name,
  has_column_privilege('huahuo_worker', 'public.account_memberships', 'user_id', 'SELECT')
  AND has_column_privilege('huahuo_worker', 'public.account_memberships', 'voiceprint_enabled', 'SELECT') AS ok;
