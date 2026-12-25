begin;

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
