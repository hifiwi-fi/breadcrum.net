begin;

do $$
declare
  target text;
begin
  foreach target in array array[
    'users', 'bookmarks', 'tags', 'bookmarks_tags', 'archives', 'episodes',
    'podcast_feeds', 'auth_tokens', 'passkeys'
  ]
  loop
    execute format('drop policy tenant_maintenance on public.%I', target);
    execute format('drop policy tenant_owner on public.%I', target);
    execute format('alter table public.%I disable row level security', target);
  end loop;
end
$$;

drop function public.breadcrum_tenant_id();

drop schema breadcrum_auth cascade;

commit;
