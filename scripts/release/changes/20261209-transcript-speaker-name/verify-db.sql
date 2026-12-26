SELECT 'audio_transcript_jsonb' AS check_name,
       EXISTS (
         SELECT 1
         FROM pg_attribute
         WHERE attrelid = 'public.content_asset_audio_transcripts'::regclass
           AND attname = 'transcript'
           AND atttypid = 'jsonb'::regtype
           AND attnotnull
           AND NOT attisdropped
       ) AS ok
UNION ALL
SELECT 'audio_transcript_asset_primary_key',
       EXISTS (
         SELECT 1
         FROM pg_constraint c
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND c.conkey = ARRAY[a.attnum]
         WHERE c.conrelid = 'public.content_asset_audio_transcripts'::regclass
           AND c.contype = 'p'
           AND a.attname = 'content_asset_id'
       )
UNION ALL
SELECT 'audio_transcript_id_unique',
       EXISTS (
         SELECT 1
         FROM pg_constraint c
         JOIN pg_attribute a ON a.attrelid = c.conrelid AND c.conkey = ARRAY[a.attnum]
         WHERE c.conrelid = 'public.content_asset_audio_transcripts'::regclass
           AND c.contype = 'u'
           AND a.attname = 'transcription_id'
       );
