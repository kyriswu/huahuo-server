-- Move only explicit collection overrides. Existing import and access keys
-- are independent. Abort the entire migration on any unexpected policy.
-- Take the lock required for the CHECK before acquiring either singleton.
-- This avoids a lock upgrade deadlock with an in-flight plan save.
LOCK TABLE public.collection_config IN ACCESS EXCLUSIVE MODE;
DO $$
DECLARE
  platform text;
  plans jsonb;
  policy jsonb;
  routes jsonb := '{}'::jsonb;
  previous jsonb;
BEGIN
  SELECT platforms INTO STRICT plans FROM public.collection_config WHERE singleton FOR UPDATE;
  SELECT "values" INTO STRICT previous FROM public.runtime_configuration WHERE singleton FOR UPDATE;
  FOREACH platform IN ARRAY ARRAY['xiaohongshu','douyin','bilibili'] LOOP
    policy := plans->platform->'providers';
    IF policy IS NULL THEN CONTINUE; END IF;
    IF (jsonb_typeof(policy) = 'object'
        AND policy ?& ARRAY['search','detail','fallback','media']
        AND policy - ARRAY['search','detail','fallback','media'] = '{}'::jsonb
        AND policy->>'search' IN ('justone','tikhub')
        AND policy->>'detail' IN ('justone','tikhub')
        AND (policy->'fallback' = 'null'::jsonb OR
          (policy->>'fallback' IN ('justone','tikhub') AND policy->>'fallback' <> policy->>'detail'))
        AND (policy->'media' = 'null'::jsonb OR
          (platform = 'bilibili' AND policy->>'media' = 'tikhub'))
        AND (platform <> 'bilibili' OR policy->>'media' = 'tikhub' OR
          (policy->>'detail' = 'justone' AND policy->'fallback' = 'null'::jsonb))) IS NOT TRUE
        OR previous ? ('collectionProvider.' || platform) THEN
      RAISE EXCEPTION 'Invalid or conflicting collection provider settings for %', platform;
    END IF;
    routes := routes || jsonb_build_object('collectionProvider.' || platform, policy);
    plans := plans #- ARRAY[platform,'providers'];
  END LOOP;
  IF routes <> '{}'::jsonb THEN
    UPDATE public.runtime_configuration SET "values" = previous || routes,
      revision = revision + 1, updated_at = now(), updated_by = NULL WHERE singleton;
    UPDATE public.collection_config SET platforms = plans, updated_at = now() WHERE singleton;
  END IF;
END $$;

ALTER TABLE public.collection_config ADD CONSTRAINT collection_config_schedule_only
  CHECK (NOT jsonb_path_exists(platforms, '$.*.providers'));
