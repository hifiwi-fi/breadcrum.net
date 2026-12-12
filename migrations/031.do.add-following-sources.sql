create table sources (
  id uuid primary key default gen_random_uuid(),
  feed_url text not null unique,
  site_url text,
  title varchar(255),
  description text,
  format text not null check (format in ('rss', 'atom')),
  etag text,
  last_modified text,
  response_fingerprint text,
  last_polled_at timestamptz,
  last_success_at timestamptz,
  next_poll_at timestamptz not null default now(),
  dispatch_token uuid,
  consecutive_failures integer not null default 0,
  last_error text,
  disabled boolean not null default false,
  quarantined_until timestamptz,
  last_warning text,
  consecutive_anomalous_polls integer not null default 0,
  orphaned_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create index sources_due_idx on sources (next_poll_at, id) where not disabled;
create index sources_orphan_age_idx on sources ((coalesce(orphaned_at, created_at)), id);
create trigger set_timestamp_sources before update on sources
  for each row execute function trigger_set_timestamp();

comment on table sources is 'Shared external RSS or Atom sources and their polling state';
comment on column sources.id is 'Shared source identifier';
comment on column sources.feed_url is 'Canonical external feed URL';
comment on column sources.site_url is 'Public website URL advertised by the feed';
comment on column sources.title is 'Bounded plain-text feed title';
comment on column sources.description is 'Bounded plain-text feed description';
comment on column sources.format is 'Validated feed format';
comment on column sources.etag is 'HTTP entity tag from a validated response';
comment on column sources.last_modified is 'HTTP Last-Modified validator';
comment on column sources.response_fingerprint is 'Digest of the last successfully parsed response';
comment on column sources.last_polled_at is 'Most recent poll attempt';
comment on column sources.last_success_at is 'Most recent successful poll';
comment on column sources.next_poll_at is 'Next eligible poll time or dispatch lease expiry';
comment on column sources.dispatch_token is 'Token that fences stale poll jobs';
comment on column sources.consecutive_failures is 'Uninterrupted count of unsuccessful polls';
comment on column sources.last_error is 'Bounded diagnostic for the last failed poll';
comment on column sources.disabled is 'Operator-controlled polling block';
comment on column sources.quarantined_until is 'End of a temporary anomaly quarantine';
comment on column sources.last_warning is 'Bounded anomaly diagnostic';
comment on column sources.consecutive_anomalous_polls is 'Current run of anomalous polls';
comment on column sources.orphaned_at is 'Time cleanup first observed the source without follows';
comment on column sources.created_at is 'Time the source was created';
comment on column sources.updated_at is 'Time the source last changed';

create table source_follows (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null references users(id) on delete cascade,
  source_id uuid not null references sources(id) on delete cascade,
  enabled boolean not null default true,
  baseline_completed_at timestamptz,
  eligibility_xid xid8 not null default pg_current_xact_id(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (owner_id, source_id)
);

create index source_follows_enabled_idx on source_follows (source_id, id) where enabled;
create index source_follows_baseline_idx on source_follows (source_id) where enabled and baseline_completed_at is null;
create index source_follows_source_idx on source_follows (source_id);

create function trigger_set_source_follow_eligibility_xid() returns trigger language plpgsql as $$
begin
  new.eligibility_xid = pg_current_xact_id();
  return new;
end;
$$;

create trigger set_source_follow_eligibility_xid
  before update of enabled, baseline_completed_at on source_follows
  for each row when (old.enabled is distinct from new.enabled or old.baseline_completed_at is distinct from new.baseline_completed_at)
  execute function trigger_set_source_follow_eligibility_xid();
create trigger set_timestamp_source_follows before update on source_follows
  for each row execute function trigger_set_timestamp();

comment on table source_follows is 'Owner-scoped relationships to shared external sources';
comment on column source_follows.id is 'Follow identifier exposed in the Sources API';
comment on column source_follows.owner_id is 'Account that owns the follow';
comment on column source_follows.source_id is 'Shared source being followed';
comment on column source_follows.enabled is 'Whether the owner has enabled this follow';
comment on column source_follows.baseline_completed_at is 'Time initial or resumed observation finished without delivery';
comment on column source_follows.eligibility_xid is 'Transaction that created the follow or last changed its polling eligibility';
comment on column source_follows.created_at is 'Time the follow was created';
comment on column source_follows.updated_at is 'Time the follow last changed';

create table source_entries (
  id uuid primary key default gen_random_uuid(),
  source_id uuid not null references sources(id) on delete cascade,
  url text not null,
  reported_id text,
  title varchar(255),
  summary text,
  author_name varchar(255),
  reported_published_time timestamptz,
  published_time timestamptz not null,
  published_time_source text not null check (published_time_source in ('feed', 'observed')),
  content_fingerprint text not null,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (source_id, id)
);

create index source_entries_published_idx on source_entries (source_id, published_time desc, id desc);
create trigger set_timestamp_source_entries before update on source_entries
  for each row execute function trigger_set_timestamp();

comment on table source_entries is 'Logical entries observed in a shared source';
comment on column source_entries.id is 'Logical entry identifier';
comment on column source_entries.source_id is 'Shared source that published the entry';
comment on column source_entries.url is 'Canonical entry URL retained on first observation';
comment on column source_entries.reported_id is 'Bounded feed-provided identifier for diagnostics';
comment on column source_entries.title is 'Bounded plain-text entry title';
comment on column source_entries.summary is 'Bounded plain-text entry summary';
comment on column source_entries.author_name is 'Bounded plain-text author name';
comment on column source_entries.reported_published_time is 'Valid publication time reported by the feed on first observation';
comment on column source_entries.published_time is 'Immutable normalized publication time';
comment on column source_entries.published_time_source is 'Origin of normalized publication time';
comment on column source_entries.content_fingerprint is 'Digest of normalized entry metadata';
comment on column source_entries.first_seen_at is 'First successful observation of this identity';
comment on column source_entries.last_seen_at is 'Latest successful observation of this identity';
comment on column source_entries.created_at is 'Time the entry was persisted';
comment on column source_entries.updated_at is 'Time the entry last changed';

create table source_entry_identities (
  source_id uuid not null,
  source_entry_id uuid not null,
  kind text not null check (kind in ('guid', 'url')),
  value_hash text not null,
  created_at timestamptz not null default now(),
  primary key (source_id, kind, value_hash),
  foreign key (source_id, source_entry_id) references source_entries(source_id, id) on delete cascade
);

create index source_entry_identities_entry_idx on source_entry_identities (source_id, source_entry_id);

comment on table source_entry_identities is 'Hashed source-scoped aliases for logical entries';
comment on column source_entry_identities.source_id is 'Source that scopes the alias';
comment on column source_entry_identities.source_entry_id is 'Logical entry referenced by the alias';
comment on column source_entry_identities.kind is 'URL or feed-reported identifier';
comment on column source_entry_identities.value_hash is 'Versioned digest of the canonical identity';
comment on column source_entry_identities.created_at is 'Time the alias was persisted';

create table source_suppressed_entry_urls (
  source_id uuid not null references sources(id) on delete cascade,
  value_hash text not null,
  primary key (source_id, value_hash)
);

comment on table source_suppressed_entry_urls is 'URL identities observed above the per-poll entry budget, never replayed as backlog';
comment on column source_suppressed_entry_urls.source_id is 'Source that scopes the suppressed identity';
comment on column source_suppressed_entry_urls.value_hash is 'Hashed canonical URL identity';

create table source_poll_fanout (
  source_id uuid primary key references sources(id) on delete cascade,
  follow_snapshot pg_snapshot not null,
  last_follow_id uuid not null,
  cursor_follow_id uuid,
  entry_ids uuid[] not null check (cardinality(entry_ids) <= 200),
  complete_baselines boolean not null,
  max_deliveries integer not null,
  rolling_limit integer not null,
  suppressed bigint not null default 0,
  ready_at timestamptz not null default clock_timestamp()
);

create index source_poll_fanout_ready_idx on source_poll_fanout (ready_at, source_id);

comment on table source_poll_fanout is 'Durable paged follower work for the latest accepted source poll';
comment on column source_poll_fanout.source_id is 'Source whose new entries and baselines are being processed';
comment on column source_poll_fanout.follow_snapshot is 'Database snapshot used to test follow eligibility at fetch start';
comment on column source_poll_fanout.last_follow_id is 'Inclusive upper bound of the follow key range to scan';
comment on column source_poll_fanout.cursor_follow_id is 'Last follow key processed, if any';
comment on column source_poll_fanout.entry_ids is 'New entry IDs in deterministic delivery budget order';
comment on column source_poll_fanout.complete_baselines is 'Whether this response can complete baseline observations';
comment on column source_poll_fanout.max_deliveries is 'Per-follow delivery budget captured for this poll';
comment on column source_poll_fanout.rolling_limit is 'Per-follow rolling bookmark budget captured for this poll';
comment on column source_poll_fanout.suppressed is 'Number of deliveries suppressed on committed pages';
comment on column source_poll_fanout.ready_at is 'Earliest claim time for the next page, also used for fair ordering';

create table source_deliveries (
  source_follow_id uuid not null references source_follows(id) on delete cascade,
  source_entry_id uuid not null references source_entries(id) on delete cascade,
  bookmark_id uuid references bookmarks(id) on delete set null,
  status text not null check (status in ('pending', 'bookmarked', 'existing_bookmark', 'suppressed', 'failed')),
  error text,
  queued_at timestamptz,
  enqueued_at timestamptz,
  retry_attempts integer not null default 0,
  retry_after timestamptz,
  processed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (source_follow_id, source_entry_id)
);

create index source_deliveries_entry_idx on source_deliveries (source_entry_id);
create index source_deliveries_bookmark_idx on source_deliveries (bookmark_id) where bookmark_id is not null;
create index source_deliveries_pending_idx on source_deliveries (source_follow_id) where status = 'pending';
create index source_deliveries_rolling_idx on source_deliveries (source_follow_id, processed_at) where status = 'bookmarked';
create index source_deliveries_due_idx on source_deliveries ((coalesce(queued_at, created_at)), source_follow_id, source_entry_id)
  where enqueued_at is null and (status = 'pending' or (status = 'bookmarked' and bookmark_id is not null));
create trigger set_timestamp_source_deliveries before update on source_deliveries
  for each row execute function trigger_set_timestamp();

comment on table source_deliveries is 'Idempotent per-follow delivery decisions and bookmark links';
comment on column source_deliveries.source_follow_id is 'Follow receiving the entry';
comment on column source_deliveries.source_entry_id is 'Logical entry being delivered';
comment on column source_deliveries.bookmark_id is 'Resulting bookmark, cleared when it is deleted';
comment on column source_deliveries.status is 'Outcome of automatic bookmark delivery';
comment on column source_deliveries.error is 'Bounded diagnostic for suppression or failure';
comment on column source_deliveries.queued_at is 'Last attempted delivery dispatch lease';
comment on column source_deliveries.enqueued_at is 'Time bookmark resolution was successfully queued';
comment on column source_deliveries.retry_attempts is 'Number of transient delivery processing failures recorded';
comment on column source_deliveries.retry_after is 'Earliest time to retry delivery processing after a transient failure';
comment on column source_deliveries.processed_at is 'Time the delivery outcome was recorded';
comment on column source_deliveries.created_at is 'Time the delivery was persisted';
comment on column source_deliveries.updated_at is 'Time the delivery last changed';
