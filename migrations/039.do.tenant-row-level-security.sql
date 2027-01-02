begin;

create schema breadcrum_auth;
revoke all on schema breadcrum_auth from public;

create function breadcrum_auth.password_login(identifier text, candidate text)
returns table (
  id uuid, email public.email_address, username public.valid_username,
  email_confirmed boolean, newsletter_subscription boolean, admin boolean,
  created_at timestamptz, updated_at timestamptz
)
language sql stable security definer set search_path = pg_catalog, pg_temp
as $$
  select u.id, u.email, u.username, u.email_confirmed, u.newsletter_subscription,
    u.admin, u.created_at, u.updated_at
  from public.users u
  where case when strpos(identifier, '@') > 0
    then u.email operator(public.=) identifier::public.citext
    else u.username operator(public.=) identifier::public.citext
  end
  and u.password = public.crypt(candidate, u.password)
$$;

create function breadcrum_auth.jwt_token(account uuid, token_id uuid)
returns table (jti uuid, owner_id uuid, needs_update boolean)
language sql stable security definer set search_path = pg_catalog, pg_temp
as $$
  select t.jti, t.owner_id, t.last_seen < now() - interval '24 hours'
  from public.auth_tokens t
  where t.jti = token_id and t.owner_id = account and t.token_hash is null
$$;

create function breadcrum_auth.api_key(digest text)
returns table (jti uuid, owner_id uuid, username public.valid_username, needs_update boolean)
language sql stable security definer set search_path = pg_catalog, pg_temp
as $$
  select t.jti, t.owner_id, u.username, t.last_seen < now() - interval '24 hours'
  from public.auth_tokens t
  join public.users u on u.id = t.owner_id
  where t.token_hash = digest and t.source = 'api'
$$;

create function breadcrum_auth.passkey(credential text)
returns table (
  id uuid, user_id uuid, credential_id text, public_key text,
  algorithm text, counter bigint, transports text[]
)
language sql stable security definer set search_path = pg_catalog, pg_temp
as $$
  select p.id, p.user_id, p.credential_id, p.public_key, p.algorithm::text, p.counter, p.transports::text[]
  from public.passkeys p
  where p.credential_id = credential
$$;

create function breadcrum_auth.feed_token(account uuid, feed uuid, credential text)
returns table (id uuid, username public.valid_username)
language sql stable security definer set search_path = pg_catalog, pg_temp
as $$
  select pf.id, u.username
  from public.podcast_feeds pf
  join public.users u on u.id = pf.owner_id
  where pf.owner_id = account and pf.id = feed and pf.token = credential
$$;

create function breadcrum_auth.username_exists(candidate text)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp
as $$
  select exists (
    select from public.users u where u.username operator(public.=) candidate::public.citext
  )
$$;

create function breadcrum_auth.email_exists(candidate text)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp
as $$
  select exists (
    select from public.users u where u.email operator(public.=) candidate::public.citext
  )
$$;

create function breadcrum_auth.email_disabled(candidate text)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp
as $$
  select exists (
    select from public.email_blackhole b where b.email operator(public.=) candidate::public.citext and b.disabled
  )
$$;

create function breadcrum_auth.reset_account(candidate text)
returns table (id uuid, email public.email_address, username public.valid_username)
language sql stable security definer set search_path = pg_catalog, pg_temp
as $$
  select u.id, u.email, u.username
  from public.users u
  where u.email operator(public.=) candidate::public.citext
$$;

create function breadcrum_auth.reset_matches(account uuid, token_digest text)
returns boolean
language sql stable security definer set search_path = pg_catalog, pg_temp
as $$
  select exists (
    select from public.users u
    where u.id = account and (
      u.password_reset_token = 'sha256:' || token_digest
      or (u.password_reset_token ~ '^[a-f0-9]{64}$'
        and encode(public.digest(u.password_reset_token, 'sha256'), 'hex') = token_digest)
    )
  )
$$;

create function breadcrum_auth.unsubscribe(candidate text)
returns void
language sql security definer set search_path = pg_catalog, pg_temp
as $$
  update public.users u set newsletter_subscription = false
  where u.email operator(public.=) candidate::public.citext
$$;

revoke all on all functions in schema breadcrum_auth from public;

create function public.breadcrum_tenant_id()
returns uuid
language sql stable
set search_path = pg_catalog, pg_temp
as $$
  select nullif(current_setting('app.current_user_id', true), '')::uuid
$$;

-- The maintenance membership and table privileges are provisioned separately
-- by the database administrator. Unprovisioned roles match neither policy.
do $$
declare
  target record;
begin
  for target in
    select * from (values
      ('users', 'id'), ('bookmarks', 'owner_id'), ('tags', 'owner_id'),
      ('bookmarks_tags', 'owner_id'), ('archives', 'owner_id'),
      ('episodes', 'owner_id'), ('podcast_feeds', 'owner_id'),
      ('auth_tokens', 'owner_id'), ('passkeys', 'user_id')
    ) as tables(name, owner_column)
  loop
    execute format('alter table public.%I enable row level security', target.name);
    execute format(
      'create policy tenant_owner on public.%1$I
       using (%2$I = public.breadcrum_tenant_id())
       with check (%2$I = public.breadcrum_tenant_id())',
      target.name, target.owner_column
    );
    execute format(
      'create policy tenant_maintenance on public.%I
       using (pg_has_role(current_user, to_regrole(''breadcrum_maintenance''), ''usage''))
       with check (pg_has_role(current_user, to_regrole(''breadcrum_maintenance''), ''usage''))',
      target.name
    );
  end loop;
end
$$;

commit;
