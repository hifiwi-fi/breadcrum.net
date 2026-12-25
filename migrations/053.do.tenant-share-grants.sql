begin;

create schema breadcrum_sharing;
revoke all on schema breadcrum_sharing from public;

create type public.share_permission as enum ('read');

create table public.bookmark_shares (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null,
  resource_id uuid not null,
  recipient_id uuid not null references public.users(id) on delete cascade,
  permission public.share_permission not null default 'read',
  include_archives boolean not null default false,
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  check (owner_id <> recipient_id),
  unique (resource_id, recipient_id),
  foreign key (owner_id, resource_id) references public.bookmarks(owner_id, id) on delete cascade
);

create table public.archive_shares (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null,
  resource_id uuid not null,
  recipient_id uuid not null references public.users(id) on delete cascade,
  permission public.share_permission not null default 'read',
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  check (owner_id <> recipient_id),
  unique (resource_id, recipient_id),
  foreign key (owner_id, resource_id) references public.archives(owner_id, id) on delete cascade
);

create index bookmark_shares_recipient on public.bookmark_shares (recipient_id, resource_id);
create index archive_shares_recipient on public.archive_shares (recipient_id, resource_id);

alter table public.bookmark_shares enable row level security;
alter table public.archive_shares enable row level security;

create policy owner_grants on public.bookmark_shares
  using (owner_id = public.breadcrum_tenant_id()) with check (owner_id = public.breadcrum_tenant_id());
create policy owner_grants on public.archive_shares
  using (owner_id = public.breadcrum_tenant_id()) with check (owner_id = public.breadcrum_tenant_id());
create policy recipient_grants on public.bookmark_shares for select
  using (recipient_id = public.breadcrum_tenant_id() and (expires_at is null or expires_at > now()));
create policy recipient_grants on public.archive_shares for select
  using (recipient_id = public.breadcrum_tenant_id() and (expires_at is null or expires_at > now()));

-- Policies can invoke these predicates without granting the worker or other
-- resource readers access to the grant tables or the private schema.
create function breadcrum_sharing.can_read_bookmark(resource uuid)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp
as $$
  select exists (
    select from public.bookmark_shares s
    where s.resource_id = resource and s.recipient_id = public.breadcrum_tenant_id()
      and (s.expires_at is null or s.expires_at > now())
  )
$$;

create function breadcrum_sharing.can_read_archive(resource uuid, bookmark uuid)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp
as $$
  select exists (
    select from public.archive_shares s
    where s.resource_id = resource and s.recipient_id = public.breadcrum_tenant_id()
      and (s.expires_at is null or s.expires_at > now())
  ) or exists (
    select from public.bookmark_shares s
    where s.resource_id = bookmark and s.recipient_id = public.breadcrum_tenant_id()
      and s.include_archives and (s.expires_at is null or s.expires_at > now())
  )
$$;

-- The ordinary API role keeps owner-only access to the underlying rows.
create policy shared_bookmark_read on public.bookmarks for select using (
  pg_has_role(current_user, to_regrole('breadcrum_share_projection'), 'usage')
  and breadcrum_sharing.can_read_bookmark(bookmarks.id)
);
create policy shared_archive_read on public.archives for select using (
  pg_has_role(current_user, to_regrole('breadcrum_share_projection'), 'usage')
  and breadcrum_sharing.can_read_archive(archives.id, archives.bookmark_id)
);

create function breadcrum_sharing.recipient(candidate text)
returns uuid
language sql stable security definer set search_path = pg_catalog, pg_temp
as $$
  select u.id
  from public.users u
  where public.breadcrum_tenant_id() is not null
    and u.username operator(public.=) candidate::public.citext and not u.disabled
$$;

create function breadcrum_sharing.recipient_label(recipient uuid)
returns public.valid_username
language sql stable security definer set search_path = pg_catalog, pg_temp
as $$
  select u.username from public.users u
  where u.id = recipient and (
    exists (
      select from public.bookmark_shares s
      where s.owner_id = public.breadcrum_tenant_id() and s.recipient_id = recipient
    )
    or exists (
      select from public.archive_shares s
      where s.owner_id = public.breadcrum_tenant_id() and s.recipient_id = recipient
    )
  )
$$;

create function breadcrum_sharing.bookmarks(resource uuid, after_id uuid, page_size integer)
returns table (id uuid, url text, title text, created_at timestamptz, updated_at timestamptz)
language sql stable security definer set search_path = pg_catalog, pg_temp
as $$
  select b.id, b.url, b.title, b.created_at, b.updated_at
  from public.bookmarks b
  where (resource is null or b.id = resource) and (after_id is null or b.id > after_id)
    and b.url ~* '^https?://'
    and breadcrum_sharing.can_read_bookmark(b.id)
  order by b.id
  fetch first (least(greatest(page_size, 1), 101)) rows only
$$;

create function breadcrum_sharing.archives(resource uuid, after_id uuid, page_size integer, include_content boolean)
returns table (
  id uuid, url text, title text, created_at timestamptz, updated_at timestamptz,
  extraction_method text, ready boolean, text_content text
)
language sql stable security definer set search_path = pg_catalog, pg_temp
as $$
  select a.id, a.url, a.title, a.created_at, a.updated_at, a.extraction_method::text, a.ready,
    case when include_content then a.text_content end
  from public.archives a
  where (resource is null or a.id = resource) and (after_id is null or a.id > after_id)
    and a.url ~* '^https?://'
    and breadcrum_sharing.can_read_archive(a.id, a.bookmark_id)
  order by a.id
  fetch first (least(greatest(page_size, 1), 101)) rows only
$$;

revoke all on all functions in schema breadcrum_sharing from public;
grant execute on function breadcrum_sharing.can_read_bookmark(uuid),
  breadcrum_sharing.can_read_archive(uuid, uuid) to public;

commit;
