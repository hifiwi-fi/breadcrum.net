begin;

drop index episodes_owner_tsv_idx;
drop index archives_owner_tsv_idx;
drop index bookmarks_owner_tsv_idx;

create index bookmarks_tsv_idx on bookmarks using gin (tsv);
create index archives_tsv_idx on archives using gin (tsv);
create index episodes_tsv_idx on episodes using gin (tsv);

-- Leave btree_gin installed because its lifecycle is managed separately.

commit;
