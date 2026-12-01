ALTER TABLE public.admin_users
  ADD COLUMN feishu_subject text UNIQUE,
  ADD COLUMN feishu_name text,
  ADD CONSTRAINT admin_users_feishu_identity_pair CHECK ((feishu_subject IS NULL) = (feishu_name IS NULL));
