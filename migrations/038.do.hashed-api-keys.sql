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

-- Hash any outstanding plaintext one-time account links in place.
update users
set email_verify_token = case
      when email_verify_token ~ '^[0-9a-f]{64}$'
      then 'sha256:' || encode(digest(email_verify_token, 'sha256'), 'hex')
      else email_verify_token
    end,
    pending_email_update_token = case
      when pending_email_update_token ~ '^[0-9a-f]{64}$'
      then 'sha256:' || encode(digest(pending_email_update_token, 'sha256'), 'hex')
      else pending_email_update_token
    end,
    password_reset_token = case
      when password_reset_token ~ '^[0-9a-f]{64}$'
      then 'sha256:' || encode(digest(password_reset_token, 'sha256'), 'hex')
      else password_reset_token
    end
where email_verify_token ~ '^[0-9a-f]{64}$'
   or pending_email_update_token ~ '^[0-9a-f]{64}$'
   or password_reset_token ~ '^[0-9a-f]{64}$';

commit;
