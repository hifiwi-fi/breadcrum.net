-- The new tag FK rejects historical mismatches rather than changing or deleting links.
update bookmarks_tags
set owner_id = bookmarks.owner_id
from bookmarks
where bookmarks_tags.bookmark_id = bookmarks.id
  and bookmarks_tags.owner_id is null;
