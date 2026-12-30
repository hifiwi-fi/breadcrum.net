begin;

alter table users
  add constraint fk_default_podcast_feed foreign key (default_podcast_feed_id)
    references podcast_feeds (id),
  drop constraint fk_default_podcast_feed_tenant;

alter table episodes
  add constraint fk_bookmark foreign key (bookmark_id)
    references bookmarks (id) on delete cascade,
  add constraint fk_podcast_feed foreign key (podcast_feed_id)
    references podcast_feeds (id) on delete cascade,
  drop constraint fk_podcast_feed_tenant,
  drop constraint fk_bookmark_tenant;

alter table archives
  add constraint fk_bookmark foreign key (bookmark_id)
    references bookmarks (id) on delete cascade,
  drop constraint fk_bookmark_tenant;

alter table bookmarks_tags
  add constraint fk_bookmark foreign key (bookmark_id)
    references bookmarks (id) on delete cascade,
  add constraint fk_tag foreign key (tag_id)
    references tags (id) on delete cascade,
  drop constraint fk_tag_tenant,
  drop constraint fk_bookmark_tenant,
  drop column owner_id;

create or replace function prune_tags() returns trigger as $$
begin
  delete from tags
  where id in (
    select id from tags
    left outer join bookmarks_tags on tags.id = bookmarks_tags.tag_id
    where bookmarks_tags.tag_id is null
  );
  return new;
end;
$$ language plpgsql;

alter table podcast_feeds drop constraint podcast_feeds_owner_id_id_key;
alter table tags drop constraint tags_owner_id_id_key;
alter table bookmarks drop constraint bookmarks_owner_id_id_key;

commit;
