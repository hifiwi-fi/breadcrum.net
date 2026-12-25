begin;

drop policy shared_archive_read on public.archives;
drop policy shared_bookmark_read on public.bookmarks;
drop schema breadcrum_sharing cascade;
drop table public.archive_shares, public.bookmark_shares;
drop type public.share_permission;

commit;
