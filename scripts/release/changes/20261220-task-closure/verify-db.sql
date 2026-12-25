SELECT 'task_outbox_open_order' AS check_name, EXISTS (
  SELECT 1
  FROM pg_index i
  JOIN pg_class c ON c.oid=i.indexrelid
  JOIN pg_am am ON am.oid=c.relam
  WHERE i.indrelid='public.task_outbox'::regclass
    AND i.indexrelid=to_regclass('public.task_outbox_open_order')
    AND i.indisvalid AND i.indisready AND am.amname='btree'
    AND i.indnkeyatts=2 AND i.indnatts=2
    AND pg_get_indexdef(i.indexrelid,1,true)='available_at'
    AND pg_get_indexdef(i.indexrelid,2,true)='id'
    AND pg_get_expr(i.indpred,i.indrelid)='(status = ANY (ARRAY[''pending''::text, ''delivering''::text]))'
) AS ok;
