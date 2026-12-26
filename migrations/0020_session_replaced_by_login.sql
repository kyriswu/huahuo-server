ALTER TABLE public.user_sessions
    ADD COLUMN replaced_by_login boolean NOT NULL DEFAULT false;
