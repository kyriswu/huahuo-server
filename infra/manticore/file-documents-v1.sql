-- One row per retrievable slice of an immutable, account-owned document.
CREATE TABLE IF NOT EXISTS huahuo_file_document_chunks_v1 (
  chunk_id string,
  document_id string,
  user_id string,
  ordinal integer,
  source_start integer,
  source_end integer,
  core_start integer,
  core_end integer,
  content_hash string,
  body text
) charset_table='non_cont' ngram_chars='cjk' ngram_len='1' rt_mem_limit='32M';

-- Only documents with at most 20,000 Unicode code points have a complete body row.
CREATE TABLE IF NOT EXISTS huahuo_file_document_short_v1 (
  document_id string,
  user_id string,
  content_hash string,
  body text stored
) rt_mem_limit='8M';
