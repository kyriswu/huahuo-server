CREATE TABLE IF NOT EXISTS world_articles_v1 (
  article_id bigint, record_kind string, platform string,
  platform_item_id string, source_url string,
  title_raw text stored, description_raw text stored,
  author_name string, cover_url string, media_kind string,
  topics_json text stored, published_ms bigint,
  first_seen_ms bigint, last_seen_ms bigint, collected_ms bigint,
  material_state string, parts_json text stored,
  input_hash string, active_build_id bigint, index_spec string,
  access_mode string, withdrawn_ms bigint
) charset_table='non_cjk,chinese' rt_mem_limit='16M';

CREATE TABLE IF NOT EXISTS world_source_blocks_v1 (
  article_id bigint, part string, ordinal int,
  start_utf16 bigint, end_utf16 bigint,
  raw_text text stored, block_hash string
) charset_table='non_cjk,chinese' rt_mem_limit='32M';

CREATE TABLE IF NOT EXISTS world_search_chunks_v1 (
  article_id bigint, build_id bigint, part string, ordinal int,
  start_utf16 bigint, end_utf16 bigint,
  first_block_id bigint, last_block_id bigint,
  fragment_hash string, platform string, published_ms bigint,
  title_terms text indexed, topic_terms text indexed,
  heading_terms text indexed, body_terms text indexed
) charset_table='non_cjk,chinese' morphology='none'
  index_field_lengths='1' rt_mem_limit='32M';
