begin;

-- Keep the validated check in place until PostgreSQL has used it to skip a scan.
alter table bookmarks_tags alter column owner_id set not null;
alter table bookmarks_tags
  drop constraint bookmarks_tags_owner_not_null,
  drop constraint fk_bookmark,
  drop constraint fk_tag;

alter table archives drop constraint fk_bookmark;
alter table episodes drop constraint fk_bookmark, drop constraint fk_podcast_feed;
alter table users drop constraint fk_default_podcast_feed;

commit;
