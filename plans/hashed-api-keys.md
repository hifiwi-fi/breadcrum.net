# Hashed API keys and one-time account tokens

The tenant stack lands JWT owner checks before this work.
Existing API JWTs, web sessions, and passkey sessions continue to authenticate using those checks.
Opaque API keys retain the existing `auth_tokens` management endpoints and stable `jti` IDs.
The creation response contains the key once and sets `Cache-Control: no-store`.
The browser stores the key in the create form's component state until Hide or unmount.
Subsequent account views show only a display prefix.

## Rollout

1. Apply migration 038 after the tenant and database timeout migrations.
   Migration 038 adds the `token_hash` and `token_prefix` columns and hashes any outstanding plaintext one-time account tokens in place inside the same transaction.
2. Deploy the updated API image.
   New API keys are issued as opaque `bc_ak_` bearer credentials with only their SHA-256 digest stored in `auth_tokens`.
   New email verification, email change, and password reset links retain their existing URL format and store a tagged digest in the existing token column.
   Existing API JWTs continue to authenticate via `jti` and can be revoked individually or retired in a separate rollout.

Podcast feed tokens have a separate subscription and rotation workflow.
Track feed token changes separately, together with compatibility for existing subscriptions and eventual tenant-scoped RLS.
