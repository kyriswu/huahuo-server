-- Ordered claims can stop at the first available row instead of sorting the open backlog.
CREATE INDEX task_outbox_open_order ON public.task_outbox (available_at, id)
  WHERE status IN ('pending', 'delivering');
