CREATE TABLE IF NOT EXISTS huahuo_chat_messages_v1 (
  user_id string,
  conversation_id string,
  message_id string,
  role integer,
  created_at bigint,
  body text
) charset_table='non_cont' ngram_chars='cjk' ngram_len='1' rt_mem_limit='32M';
