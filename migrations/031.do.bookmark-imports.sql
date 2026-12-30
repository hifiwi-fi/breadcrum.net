create table bookmark_imports (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references users(id) on delete cascade,
  status text not null check (status in ('queued', 'processing', 'completed', 'failed', 'cancelled')),
  format text not null check (format in ('pinboard-json', 'pinboard-xml', 'netscape-html')),
  filename text,
  options jsonb not null default '{}' check (jsonb_typeof(options) = 'object'),
  total_count integer not null default 0 check (total_count >= 0),
  processed_count integer not null default 0 check (processed_count between 0 and total_count),
  created_count integer not null default 0 check (created_count >= 0),
  updated_count integer not null default 0 check (updated_count >= 0),
  skipped_count integer not null default 0 check (skipped_count >= 0),
  error_count integer not null default 0 check (error_count >= 0),
  errors jsonb not null default '[]' check (jsonb_typeof(errors) = 'array' and jsonb_array_length(errors) <= 100),
  payload jsonb check (jsonb_typeof(payload) = 'array' and jsonb_array_length(payload) <= total_count),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  completed_at timestamptz,
  check (processed_count = created_count + updated_count + skipped_count + error_count)
);

create index bookmark_imports_owner_created_idx on bookmark_imports (owner_id, created_at desc);
create unique index bookmark_imports_one_active_per_owner_idx on bookmark_imports (owner_id)
  where status in ('queued', 'processing');
create index bookmark_imports_active_updated_idx on bookmark_imports (updated_at, id)
  where status in ('queued', 'processing');

create trigger set_timestamp_bookmark_imports
  before update on bookmark_imports
  for each row
  execute function trigger_set_timestamp();

comment on table bookmark_imports is 'Bookmark import history and temporary normalized upload staging';
comment on column bookmark_imports.id is 'Import identifier';
comment on column bookmark_imports.owner_id is 'User who requested the import';
comment on column bookmark_imports.status is 'Current import lifecycle state';
comment on column bookmark_imports.format is 'Detected format of the source upload';
comment on column bookmark_imports.filename is 'Original upload filename, if supplied';
comment on column bookmark_imports.options is 'Import options chosen for this upload';
comment on column bookmark_imports.total_count is 'Total source rows, including invalid rows and in-file duplicates';
comment on column bookmark_imports.processed_count is 'Rows accounted for by the parser or a committed worker chunk';
comment on column bookmark_imports.created_count is 'New bookmarks inserted by this import';
comment on column bookmark_imports.updated_count is 'Existing bookmarks updated or merged by this import';
comment on column bookmark_imports.skipped_count is 'Existing bookmarks skipped and duplicate rows within the upload';
comment on column bookmark_imports.error_count is 'Source rows that could not be imported';
comment on column bookmark_imports.errors is 'Capped row errors and optional sanitized job failure diagnostic';
comment on column bookmark_imports.payload is 'Ordered array of normalized items with source indexes, cleared on termination';
comment on column bookmark_imports.created_at is 'When the import was staged';
comment on column bookmark_imports.updated_at is 'When the import was last modified';
comment on column bookmark_imports.completed_at is 'When the import reached a terminal state';
