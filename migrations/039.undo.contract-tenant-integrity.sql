begin;

alter table bookmarks_tags
  add constraint bookmarks_tags_owner_not_null check (owner_id is not null),
  alter column owner_id drop not null,
  add constraint fk_bookmark foreign key (bookmark_id)
    references bookmarks (id) on delete cascade,
  add constraint fk_tag foreign key (tag_id)
    references tags (id) on delete cascade;

alter table archives
  add constraint fk_bookmark foreign key (bookmark_id)
    references bookmarks (id) on delete cascade;

alter table episodes
  add constraint fk_bookmark foreign key (bookmark_id)
    references bookmarks (id) on delete cascade,
  add constraint fk_podcast_feed foreign key (podcast_feed_id)
    references podcast_feeds (id) on delete cascade;

alter table users
  add constraint fk_default_podcast_feed foreign key (default_podcast_feed_id)
    references podcast_feeds (id);

commit;
