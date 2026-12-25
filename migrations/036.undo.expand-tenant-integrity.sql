begin;

alter table users drop constraint fk_default_podcast_feed_tenant;
alter table episodes drop constraint fk_podcast_feed_tenant, drop constraint fk_bookmark_tenant;
alter table archives drop constraint fk_bookmark_tenant;

drop trigger fill_bookmarks_tags_owner on bookmarks_tags;
drop function fill_bookmarks_tags_owner();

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

alter table bookmarks_tags
  drop constraint fk_tag_tenant,
  drop constraint fk_bookmark_tenant,
  drop constraint bookmarks_tags_owner_not_null,
  drop column owner_id;

commit;
