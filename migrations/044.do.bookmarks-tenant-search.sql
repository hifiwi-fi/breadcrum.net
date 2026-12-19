create index concurrently bookmarks_owner_tsv_idx
  on bookmarks using gin (owner_id, tsv);
