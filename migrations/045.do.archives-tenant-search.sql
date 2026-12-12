create index concurrently archives_owner_tsv_idx
  on archives using gin (owner_id, tsv);
