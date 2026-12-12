create index concurrently idx_bookmarks_owner_created_at
  on bookmarks (owner_id, created_at desc);
