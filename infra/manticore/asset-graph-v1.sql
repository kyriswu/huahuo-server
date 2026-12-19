CREATE TABLE IF NOT EXISTS huahuo_asset_graph_slots_v1 (
  user_id string,
  asset_id string,
  source_version string,
  slot integer,
  search_text text,
  embedding float_vector knn_type='hnsw' knn_dims='512' hnsw_similarity='cosine' quantization='8bit'
) charset_table='non_cont' ngram_chars='cjk' ngram_len='1' rt_mem_limit='16M';
