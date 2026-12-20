-- Run in a fresh connection against an authorized database or read replica.
-- Aggregate observations only. Investigate nonzero integrity counts and interpret backlog in its SLA window.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '5s';
SET LOCAL lock_timeout = '300ms';
SET LOCAL search_path = pg_catalog, public;
WITH
  bound AS (
    SELECT t.id,t.user_id,t.state,t.reservation_id,r.user_id AS owner_id,
           r.task_id,r.status,r.reserved_credits
      FROM public.tasks t
      LEFT JOIN public.credit_reservations r ON r.reservation_id=t.reservation_id
     WHERE t.reservation_id IS NOT NULL
  ),
  lot_totals AS (
    SELECT x.reservation_id,sum(x.credits) AS amount,
           bool_or(l.user_id IS DISTINCT FROM r.user_id) AS wrong_owner
      FROM public.credit_reservation_lots x
      JOIN public.credit_reservations r USING (reservation_id)
      LEFT JOIN public.credit_lots l USING (lot_id)
     GROUP BY x.reservation_id
  ),
  ledger AS (
    SELECT user_id, date_trunc('month',created_at AT TIME ZONE 'UTC')::date AS period_start,
           sum(credits) AS amount
      FROM public.credit_ledger_entries WHERE entry_type='commit'
     GROUP BY 1,2
  ),
  counts AS (
    SELECT 'integrity' AS class,'terminal_with_running_attempt' AS signal,count(*) AS n
      FROM public.tasks t
     WHERE t.state IN ('succeeded','failed','cancelled')
       AND EXISTS (SELECT 1 FROM public.task_attempts a WHERE a.task_id=t.id AND a.state='running')
    UNION ALL
    SELECT 'integrity','noncurrent_running_attempt',count(*) FROM public.task_attempts a
      JOIN public.tasks t ON t.id=a.task_id
     WHERE a.state='running' AND a.attempt_no<>t.attempt_no
    UNION ALL
    SELECT 'integrity','terminal_with_open_delivery',count(*) FROM public.task_outbox o
      JOIN public.tasks t ON t.id=o.task_id
     WHERE o.status IN ('pending','delivering') AND t.state IN ('succeeded','failed','cancelled')
    UNION ALL
    SELECT 'integrity','open_outbox_without_task',count(*) FROM public.task_outbox o
     WHERE o.status IN ('pending','delivering')
       AND NOT EXISTS (SELECT 1 FROM public.tasks t WHERE t.id=o.task_id)
    UNION ALL
    SELECT 'integrity','succeeded_without_matching_result',count(*)
      FROM public.tasks t WHERE t.state='succeeded'
       AND NOT EXISTS (SELECT 1 FROM public.task_results r WHERE r.task_id=t.id AND r.id=t.result_id)
       AND NOT (t.kind='content-asset.insight' AND t.result_id=t.id AND EXISTS (
         SELECT 1 FROM public.ai_template_runs r WHERE r.id=t.id AND r.user_id=t.user_id
           AND r.scene_key='content_asset_insight' AND r.state='succeeded'
       ))
    UNION ALL
    SELECT 'integrity','task_reservation_mismatch',count(*) FROM bound
     WHERE task_id IS DISTINCT FROM id OR owner_id IS DISTINCT FROM user_id OR status IS NULL
    UNION ALL
    SELECT 'integrity','terminal_reservation_state_mismatch',count(*) FROM bound
     WHERE (state='succeeded' AND status IS DISTINCT FROM 'committed')
        OR (state IN ('failed','cancelled') AND status IS DISTINCT FROM 'released')
    UNION ALL
    SELECT 'integrity','unattached_task_reservation',count(*) FROM public.credit_reservations r
      WHERE r.task_id IS NOT NULL AND r.status='reserved'
        AND NOT EXISTS (SELECT 1 FROM public.tasks t WHERE t.id=r.task_id
          AND t.user_id=r.user_id AND t.reservation_id=r.reservation_id)
    UNION ALL
    SELECT 'integrity','reservation_lot_mismatch',count(*) FROM public.credit_reservations r
      LEFT JOIN lot_totals l USING (reservation_id)
     WHERE r.status IN ('reserved','committed') AND (l.wrong_owner OR coalesce(l.amount,0)<>r.reserved_credits)
    UNION ALL
    SELECT 'integrity','reserved_lot_balance_mismatch',count(*) FROM public.credit_lots l
      LEFT JOIN (
        SELECT x.lot_id,sum(x.credits) AS amount FROM public.credit_reservation_lots x
          JOIN public.credit_reservations r USING (reservation_id) WHERE r.status='reserved' GROUP BY x.lot_id
      ) r USING(lot_id)
      WHERE l.reserved_credits<>coalesce(r.amount,0)
    UNION ALL
    SELECT 'policy','utc_settlement_user_month_mismatch',count(*) FROM ledger l
      FULL OUTER JOIN public.usage_periods u USING (user_id,period_start)
     WHERE coalesce(l.amount,0)<>coalesce(u.settled_credits,0)
    UNION ALL
    SELECT 'backlog','ordinary_due_60s_without_open_or_recent_delivery',count(*)
      FROM public.tasks t
     WHERE t.queue IN ('indexing','transcription','extraction','generation','maintenance')
       AND t.state IN ('queued','retry_scheduled') AND t.external_state='none'
       AND t.available_at<now()-interval '60 seconds'
       AND NOT EXISTS (SELECT 1 FROM public.task_outbox o WHERE o.task_id=t.id
          AND (o.status IN ('pending','delivering') OR o.sent_at>now()-interval '60 seconds'))
    UNION ALL
    SELECT 'backlog','outbox_overdue_60s',count(*) FROM public.task_outbox
     WHERE (status='pending' AND available_at<now()-interval '60 seconds')
        OR (status='delivering' AND lease_until<now()-interval '60 seconds')
    UNION ALL
    SELECT 'backlog','graph_due_60s_without_active_account_lease',count(*)
      FROM public.content_events e
     WHERE e.graph_source IS NOT NULL AND e.graph_due_at<now()-interval '60 seconds'
       AND NOT EXISTS (SELECT 1 FROM public.asset_graph_accounts g WHERE g.user_id=e.user_id AND g.lease_until>now())
  )
SELECT class,signal,n FROM counts ORDER BY class,signal;
ROLLBACK;
