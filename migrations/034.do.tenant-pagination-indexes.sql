begin;

create index idx_bookmarks_owner_created_at
  on bookmarks (owner_id, created_at desc);

create index idx_archives_owner_created_at
  on archives (owner_id, created_at desc);

create index idx_episodes_owner_created_at
  on episodes (owner_id, created_at desc);

commit;
