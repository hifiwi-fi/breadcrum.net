begin;

drop index if exists idx_auth_tokens_token_hash;
-- Opaque keys cannot authenticate once the digest column is removed.
delete from auth_tokens where token_hash is not null;
alter table auth_tokens drop column token_hash, drop column token_prefix;

commit;
