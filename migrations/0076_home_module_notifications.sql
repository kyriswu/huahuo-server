-- Only configuration writes emit a signal. The service chooses which keys to cache.
-- PostgreSQL delivers the key after commit and discards notifications on rollback.
CREATE FUNCTION public.notify_home_module_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM pg_notify('home_module_changes', OLD.key);
  ELSE
    PERFORM pg_notify('home_module_changes', NEW.key);
    IF TG_OP = 'UPDATE' AND OLD.key IS DISTINCT FROM NEW.key THEN
      PERFORM pg_notify('home_module_changes', OLD.key);
    END IF;
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER app_configs_home_module_changes
AFTER INSERT OR UPDATE OR DELETE ON public.app_configs
FOR EACH ROW EXECUTE FUNCTION public.notify_home_module_change();
