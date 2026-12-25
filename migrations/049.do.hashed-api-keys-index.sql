create unique index concurrently idx_auth_tokens_token_hash
  on auth_tokens (token_hash) where token_hash is not null;
