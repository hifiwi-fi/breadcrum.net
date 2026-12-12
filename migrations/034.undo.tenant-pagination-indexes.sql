begin;

drop index idx_episodes_owner_created_at;
drop index idx_archives_owner_created_at;
drop index idx_bookmarks_owner_created_at;

commit;
