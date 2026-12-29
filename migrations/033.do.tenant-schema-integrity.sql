begin;

alter table bookmarks add constraint bookmarks_owner_id_id_key unique (owner_id, id);
alter table tags add constraint tags_owner_id_id_key unique (owner_id, id);
alter table podcast_feeds add constraint podcast_feeds_owner_id_id_key unique (owner_id, id);

alter table bookmarks_tags add column owner_id uuid;

update bookmarks_tags
set owner_id = bookmarks.owner_id
from bookmarks
where bookmarks_tags.bookmark_id = bookmarks.id;

alter table bookmarks_tags alter column owner_id set not null;

-- Prune only the tag from the deleted link instead of sweeping unrelated orphan tags.
create or replace function prune_tags() returns trigger as $$
begin
  delete from tags
  where tags.id = old.tag_id
    and tags.owner_id = old.owner_id
    and not exists (
      select 1 from bookmarks_tags where tag_id = old.tag_id
    );
  return old;
end;
$$ language plpgsql;

alter table bookmarks_tags
  add constraint fk_bookmark_tenant foreign key (owner_id, bookmark_id)
    references bookmarks (owner_id, id) on delete cascade,
  add constraint fk_tag_tenant foreign key (owner_id, tag_id)
    references tags (owner_id, id) on delete cascade,
  drop constraint fk_bookmark,
  drop constraint fk_tag;

alter table archives
  add constraint fk_bookmark_tenant foreign key (owner_id, bookmark_id)
    references bookmarks (owner_id, id) on delete cascade,
  drop constraint fk_bookmark;

alter table episodes
  add constraint fk_bookmark_tenant foreign key (owner_id, bookmark_id)
    references bookmarks (owner_id, id) on delete cascade,
  add constraint fk_podcast_feed_tenant foreign key (owner_id, podcast_feed_id)
    references podcast_feeds (owner_id, id) on delete cascade,
  drop constraint fk_bookmark,
  drop constraint fk_podcast_feed;

alter table users
  add constraint fk_default_podcast_feed_tenant foreign key (id, default_podcast_feed_id)
    references podcast_feeds (owner_id, id),
  drop constraint fk_default_podcast_feed;

commit;
