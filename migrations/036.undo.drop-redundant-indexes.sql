begin;

create index idx_bookmarks_owner on bookmarks (owner_id);
create index idx_archives_owner on archives (owner_id);
create index idx_episodes_owner on episodes (owner_id);
create index idx_tags_owner on tags (owner_id);
create index idx_podcast_feeds_owner on podcast_feeds (owner_id);
create index idx_bookmarks_tags_bookmarks_id on bookmarks_tags (bookmark_id);
create index idx_auth_tokens_owner on auth_tokens (owner_id);
create index idx_passkeys_credential_id on passkeys (credential_id);

commit;
