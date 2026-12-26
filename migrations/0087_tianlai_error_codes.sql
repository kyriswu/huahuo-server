-- Preserve the reason for switching engines independently of the final task outcome.
ALTER TABLE public.funasr_jobs ADD COLUMN tianlai_error_code text;
ALTER TABLE public.asr_transcription_logs ADD COLUMN tianlai_error_code text;
GRANT SELECT (tianlai_error_code) ON public.funasr_jobs TO huahuo_scheduler;
