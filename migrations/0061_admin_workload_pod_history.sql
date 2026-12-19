CREATE TABLE public.admin_workload_pod_history (
    workload text NOT NULL CHECK (workload IN ('document-parser/pods', 'asr/cpu-pods')),
    pod_uid text NOT NULL,
    snapshot jsonb NOT NULL,
    observed_at timestamptz NOT NULL,
    ended_at timestamptz,
    PRIMARY KEY (workload, pod_uid)
);

CREATE INDEX admin_workload_pod_history_recent ON public.admin_workload_pod_history (workload, ended_at DESC, pod_uid)
    WHERE ended_at IS NOT NULL;

GRANT SELECT, INSERT, UPDATE, DELETE ON public.admin_workload_pod_history TO huahuo_admin;
GRANT SELECT (provider) ON public.funasr_allocations TO huahuo_admin;
