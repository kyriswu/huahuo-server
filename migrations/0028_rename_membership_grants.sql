-- Rename catalog objects in place to preserve existing rows, grants and ACLs.
-- Coordinate with the API switch because the previous image queries public.member.
ALTER TABLE public.member RENAME TO membership_grants;
ALTER TABLE public.membership_grants RENAME CONSTRAINT member_pkey TO membership_grants_pkey;
ALTER INDEX public.member_user_created RENAME TO membership_grants_user_created;
