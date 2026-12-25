# Hashed API keys and one-time account tokens

The tenant stack lands JWT owner checks before this work.
Existing API JWTs, web sessions, and passkey sessions continue to authenticate using those checks.
Opaque API keys retain the existing `auth_tokens` management endpoints and stable `jti` IDs.
The creation response contains the key once and sets `Cache-Control: no-store`.
The browser stores the key in the create form's component state until Hide or unmount.
Subsequent account views show only a display prefix.

## Rollout

1. Apply migrations 048 and 049 after the tenant and database timeout migrations.
   Deploy the new verifier to every API instance with `AUTH_HASHED_TOKEN_ISSUANCE=false`.
   This is the default, and keeps issuance compatible while old and new instances overlap.
2. Enable `AUTH_HASHED_TOKEN_ISSUANCE=true` after all instances can verify opaque API keys and hashed account links.
   New API keys then use random opaque bearer credentials.
   New email verification, email change, and password reset links retain their existing format and store a tagged digest in the existing token column.
3. Run `src/scripts/backfill-one-time-token-hashes.sql` through a direct connection after enabling issuance everywhere.
   This converts remaining legacy account tokens in place without changing the links or their expiration.
   It can be rerun safely.
   Existing API JWTs can be revoked individually or retired in a separate rollout.

Turning issuance off keeps both verifiers active.
After enabling issuance, rolling back to a binary that predates this change makes opaque API keys and hashed account links unusable.
If that rollback is necessary, affected users will need to create new keys or request fresh links.
The schema rollback removes opaque API key rows.

Podcast feed tokens have a separate subscription and rotation workflow.
Track feed token changes separately, together with compatibility for existing subscriptions and eventual tenant-scoped RLS.
