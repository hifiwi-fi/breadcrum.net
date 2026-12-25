-- Run as the database administrator after provisioning the tenant roles.
begin;

do $$
begin
  if to_regrole('breadcrum_share_projection') is null then
    create role breadcrum_share_projection nologin nosuperuser nobypassrls nocreatedb nocreaterole;
  elsif exists (
    select from pg_roles where rolname = 'breadcrum_share_projection'
      and (rolcanlogin or rolsuper or rolbypassrls or rolcreaterole or rolcreatedb)
  ) then
    raise exception 'The shared projection role must be restricted and unable to log in';
  end if;
end
$$;

grant usage on schema public, breadcrum_sharing to breadcrum_share_projection;
grant select (id, url, title, created_at, updated_at) on public.bookmarks to breadcrum_share_projection;
grant select (id, bookmark_id, url, title, created_at, updated_at, extraction_method, ready, text_content)
  on public.archives to breadcrum_share_projection;

grant create on schema breadcrum_sharing to breadcrum_share_projection;
alter function breadcrum_sharing.bookmarks(uuid, uuid, integer) owner to breadcrum_share_projection;
alter function breadcrum_sharing.archives(uuid, uuid, integer, boolean) owner to breadcrum_share_projection;
revoke create on schema breadcrum_sharing from breadcrum_share_projection;

grant usage on schema breadcrum_sharing to breadcrum_app;
grant execute on all functions in schema breadcrum_sharing to breadcrum_app;
grant select, insert, delete on public.bookmark_shares, public.archive_shares to breadcrum_app;
grant update (expires_at, include_archives) on public.bookmark_shares to breadcrum_app;
grant update (expires_at) on public.archive_shares to breadcrum_app;

commit;
