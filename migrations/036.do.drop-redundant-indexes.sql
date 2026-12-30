begin;

-- Covered by idx_bookmarks_owner_created_at (owner_id, created_at desc).
drop index idx_bookmarks_owner;
-- Covered by idx_archives_owner_created_at (owner_id, created_at desc).
drop index idx_archives_owner;
-- Covered by idx_episodes_owner_created_at (owner_id, created_at desc).
drop index idx_episodes_owner;
-- Covered by tags_owner_id_id_key (owner_id, id) and tags_owner_id_name_key (owner_id, name).
drop index idx_tags_owner;
-- Covered by podcast_feeds_owner_id_id_key (owner_id, id).
drop index idx_podcast_feeds_owner;
-- Covered by pkey_bookmarks_tags (bookmark_id, tag_id).
drop index idx_bookmarks_tags_bookmarks_id;
-- Covered by idx_auth_tokens_pagination (owner_id, last_seen desc, jti desc).
drop index idx_auth_tokens_owner;
-- Covered by passkeys_credential_id_key (credential_id).
drop index idx_passkeys_credential_id;

commit;
