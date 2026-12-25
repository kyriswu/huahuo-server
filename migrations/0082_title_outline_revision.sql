-- Allow automatic outline callbacks to advance a pending title task snapshot.
-- No asset columns, task kinds or data are changed.
GRANT UPDATE (body) ON TABLE public.task_inputs TO huahuo_api, huahuo_worker;
