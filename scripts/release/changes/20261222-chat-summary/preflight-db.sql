SELECT 'chat_summary_columns_available' AS check_name,
  to_regclass('public.chat_conversations') IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM pg_attribute
    WHERE attrelid=to_regclass('public.chat_conversations') AND NOT attisdropped
      AND attname IN ('summary','summary_message_at')
  ) AS ok;
