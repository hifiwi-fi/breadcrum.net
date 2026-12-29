begin;

-- btree_gin is provisioned separately; this migration does not manage its lifecycle.

drop index bookmarks_tsv_idx;
drop index archives_tsv_idx;
drop index episodes_tsv_idx;

create index bookmarks_owner_tsv_idx
  on bookmarks using gin (owner_id, tsv);

create index archives_owner_tsv_idx
  on archives using gin (owner_id, tsv);

create index episodes_owner_tsv_idx
  on episodes using gin (owner_id, tsv);

commit;
