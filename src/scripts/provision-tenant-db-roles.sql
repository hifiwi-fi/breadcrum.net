-- Run after migration 039 as the database administrator. These are NOLOGIN
-- groups. Manage each environment's login credentials outside this script.
begin;

do $$
declare
  group_name text;
begin
  foreach group_name in array array['breadcrum_app', 'breadcrum_worker', 'breadcrum_maintenance']
  loop
    if to_regrole(group_name) is null then
      execute format('create role %I nologin nosuperuser nobypassrls nocreatedb nocreaterole', group_name);
    elsif exists (
      select from pg_roles
      where rolname = group_name and (rolsuper or rolbypassrls or rolcreaterole or rolcreatedb)
    ) then
      raise exception 'Existing role % has cluster-wide privileges', group_name;
    end if;
  end loop;
end
$$;

grant usage on schema public to breadcrum_app, breadcrum_worker, breadcrum_maintenance;
grant usage on schema breadcrum_auth to breadcrum_app;
grant execute on all functions in schema breadcrum_auth to breadcrum_app;

grant select on public.feature_flags to breadcrum_app;
grant select, insert, update, delete on public.bookmarks, public.tags, public.bookmarks_tags,
  public.archives, public.episodes, public.podcast_feeds to breadcrum_app, breadcrum_worker;

grant select (id, username, email, email_confirmed, newsletter_subscription, admin, disabled,
  disabled_reason, created_at, updated_at, default_podcast_feed_id, service_notice_dismissed_hash,
  email_verify_token, email_verify_token_exp, pending_email_update, pending_email_update_token,
  pending_email_update_token_exp, password_reset_token, password_reset_token_exp)
  on public.users to breadcrum_app;
grant insert (id, username, email, password, email_verify_token, email_verify_token_exp,
  newsletter_subscription, registration_ip, registration_user_agent)
  on public.users to breadcrum_app;
grant update (username, email, email_confirmed, password, newsletter_subscription,
  default_podcast_feed_id, service_notice_dismissed_hash, email_verify_token, email_verify_token_exp,
  pending_email_update, pending_email_update_token, pending_email_update_token_exp,
  password_reset_token, password_reset_token_exp)
  on public.users to breadcrum_app;
grant select (id, default_podcast_feed_id), update (default_podcast_feed_id)
  on public.users to breadcrum_worker;

grant select (jti, owner_id, created_at, updated_at, last_seen, user_agent, ip, note, protect, source, token_prefix),
  insert (owner_id, user_agent, ip, note, protect, source, token_hash, token_prefix),
  update (user_agent, ip, note, protect, last_seen), delete
  on public.auth_tokens to breadcrum_app;
grant select, insert, update, delete on public.passkeys to breadcrum_app;

grant select on public.bookmarks, public.tags, public.bookmarks_tags, public.episodes,
  public.archives, public.podcast_feeds, public.auth_tokens, public.passkeys to breadcrum_maintenance;
grant select, update, delete on public.users to breadcrum_maintenance;
grant select, insert, update, delete on public.feature_flags, public.email_blackhole to breadcrum_maintenance;
grant insert on public.sns to breadcrum_maintenance;
grant update on public.bookmarks, public.archives, public.episodes to breadcrum_maintenance;
grant delete on public.auth_tokens to breadcrum_maintenance;

-- pg-boss manages its schema (`pgboss_v11`) using its own login. Run this script again once
-- pg-boss has initialized the schema to grant the admin dashboard read access,
-- or run: alter default privileges for role <pgboss_login> in schema pgboss_v11 grant select on tables to breadcrum_maintenance;
do $$
begin
  if to_regnamespace('pgboss_v11') is not null then
    grant usage on schema pgboss_v11 to breadcrum_maintenance;
    grant select on all tables in schema pgboss_v11 to breadcrum_maintenance;
  end if;
end
$$;

commit;
