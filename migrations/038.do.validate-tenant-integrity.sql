alter table bookmarks_tags
  validate constraint bookmarks_tags_owner_not_null,
  validate constraint fk_bookmark_tenant,
  validate constraint fk_tag_tenant;

alter table archives validate constraint fk_bookmark_tenant;

alter table episodes
  validate constraint fk_bookmark_tenant,
  validate constraint fk_podcast_feed_tenant;

alter table users validate constraint fk_default_podcast_feed_tenant;
