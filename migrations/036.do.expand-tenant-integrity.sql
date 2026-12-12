begin;

alter table bookmarks_tags add column owner_id uuid;

create function fill_bookmarks_tags_owner() returns trigger as $$
begin
  if new.owner_id is null then
    select owner_id into new.owner_id from bookmarks where id = new.bookmark_id;
  end if;
  return new;
end;
$$ language plpgsql;

create trigger fill_bookmarks_tags_owner
before insert or update on bookmarks_tags
for each row execute function fill_bookmarks_tags_owner();

create or replace function prune_tags() returns trigger as $$
begin
  -- Before backfill, the tag itself supplies the owner for an old null link,
  -- including during a bookmark cascade when the bookmark is already gone.
  delete from tags
  where tags.id = old.tag_id
    and tags.owner_id = coalesce(old.owner_id, tags.owner_id)
    and not exists (
      select 1 from bookmarks_tags where tag_id = old.tag_id
    );
  return old;
end;
$$ language plpgsql;

alter table bookmarks_tags
  add constraint bookmarks_tags_owner_not_null check (owner_id is not null) not valid,
  add constraint fk_bookmark_tenant foreign key (owner_id, bookmark_id)
    references bookmarks (owner_id, id) on delete cascade not valid,
  add constraint fk_tag_tenant foreign key (owner_id, tag_id)
    references tags (owner_id, id) on delete cascade not valid;

alter table archives
  add constraint fk_bookmark_tenant foreign key (owner_id, bookmark_id)
    references bookmarks (owner_id, id) on delete cascade not valid;

alter table episodes
  add constraint fk_bookmark_tenant foreign key (owner_id, bookmark_id)
    references bookmarks (owner_id, id) on delete cascade not valid,
  add constraint fk_podcast_feed_tenant foreign key (owner_id, podcast_feed_id)
    references podcast_feeds (owner_id, id) on delete cascade not valid;

alter table users
  add constraint fk_default_podcast_feed_tenant foreign key (id, default_podcast_feed_id)
    references podcast_feeds (owner_id, id) not valid;

commit;
