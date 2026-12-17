-- Keep the same per-pool coordination row while allowing up to five document Pods.
ALTER TABLE public.funasr_ack_node_pools
  DROP CONSTRAINT funasr_ack_node_pools_desired_operation_check,
  ADD CONSTRAINT funasr_ack_node_pools_desired_operation_check CHECK (desired_operation BETWEEN 0 AND 5),
  DROP CONSTRAINT document_ack_endpoint_observation,
  ADD CONSTRAINT document_ack_endpoint_observation CHECK (
    cardinality(document_ready_endpoints) <= 5
    AND (cardinality(document_ready_endpoints) = 0) = (document_observed_at IS NULL)
  );
