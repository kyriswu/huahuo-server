-- Existing installations of the vector-only graph table. The new field is
-- populated only when assets are processed by the graph Worker.
ALTER TABLE huahuo_asset_graph_slots_v1 ADD COLUMN search_text text;
ALTER TABLE huahuo_asset_graph_slots_v1 charset_table='non_cont' ngram_chars='cjk' ngram_len='1';
