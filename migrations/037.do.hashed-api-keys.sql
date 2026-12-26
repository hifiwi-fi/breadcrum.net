begin;

alter table auth_tokens
  add column token_hash text,
  add column token_prefix text,
  add constraint auth_tokens_key_metadata check (
    (token_hash is null and token_prefix is null)
    or (
      source = 'api'
      and token_hash is not null and token_hash ~ '^[0-9a-f]{64}$'
      and token_prefix is not null and char_length(token_prefix) = 12
    )
  );

comment on column auth_tokens.token_hash is 'SHA-256 digest of an opaque API key';
comment on column auth_tokens.token_prefix is 'Display prefix for an opaque API key';

create unique index idx_auth_tokens_token_hash
  on auth_tokens (token_hash) where token_hash is not null;

commit;
