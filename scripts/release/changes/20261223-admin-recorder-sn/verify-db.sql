SELECT 'recorder_binding_columns' AS check_name,
       count(*) = 5 AND bool_and(current_user <> 'huahuo_normal'
         OR has_column_privilege(current_user, attrelid, attnum, 'SELECT')) AS ok
FROM pg_attribute
WHERE attrelid = 'public.recorder_bindings'::regclass AND NOT attisdropped
  AND attname IN ('user_id', 'device_id', 'unbound_at', 'bound_at', 'binding_id')
UNION ALL
SELECT 'recorder_active_user_index', EXISTS (
  SELECT 1 FROM pg_index
  WHERE indexrelid = 'public.recorder_bindings_active_user'::regclass
    AND indrelid = 'public.recorder_bindings'::regclass AND indisvalid AND indisready
);
