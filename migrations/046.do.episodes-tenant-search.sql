create index concurrently episodes_owner_tsv_idx
  on episodes using gin (owner_id, tsv);
