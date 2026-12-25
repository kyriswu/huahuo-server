-- Add physical bindings and a durable targeted removal intent to the existing pool row.
-- Older assignments remain valid and conservatively block partial removal until settled.
ALTER TABLE public.funasr_ack_node_pools
  ADD COLUMN document_ready_bindings jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(document_ready_bindings) = 'object'),
  ADD COLUMN document_removal_instances jsonb NOT NULL DEFAULT '[]' CHECK (
    jsonb_typeof(document_removal_instances) = 'array' AND jsonb_array_length(document_removal_instances) <= 5);

GRANT SELECT (document_ready_bindings, document_removal_instances)
  ON TABLE public.funasr_ack_node_pools TO huahuo_admin;

-- Bound the idle-window lookup to recent ACK completions instead of scanning assignment history.
CREATE INDEX processing_node_assignments_ack_settled_at ON public.processing_node_assignments (node_id, settled_at DESC)
  WHERE settled AND snapshot ? 'ackPool';
