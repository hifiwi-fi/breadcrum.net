# Hashed API Keys and One-Time Tokens Plan

## Goals

- Replace HMAC-signed JWT API keys with opaque, high-entropy API keys whose values are only stored as cryptographic hashes in PostgreSQL.
- Guarantee that the raw API key is returned by the API and displayed in the browser exactly once at creation time, then purged from client memory when dismissed or unmounted.
- Decouple API key validity from `JWT_SECRET` so rotating web session secrets does not invalidate user API keys and a combined DB + `JWT_SECRET` leak cannot reconstruct active API keys.
- Hash all single-delivery account email tokens (`email_verify_token`, `pending_email_update_token`, and `password_reset_token`) before storing them in PostgreSQL so no raw verification or reset tokens exist at rest.
- Tighten existing JWT, constant-time comparison, and client-side token hygiene along the way.

## Current State (Audit Summary)

- API keys live in `auth_tokens` (`migrations/001.do.sql`, `020.do.auth-tokens-improvements.sql`, `022.do.auth-token-source-field.sql`) alongside `web` and `passkey` sessions (`source` enum: `'web' | 'api' | 'passkey'`).
- `POST /api/user/auth-tokens` (`src/routes/api/user/auth-tokens/create-auth-token.js`) calls `reply.createJWTToken(...)` (`src/plugins/api/jwt.js`), inserts a `jti` UUID row into `auth_tokens`, signs `{ ...user, jti }` with `JWT_SECRET` (HS256), and returns `{ token, auth_token }`.
- The raw JWT string is not saved in Postgres and is never returned by `GET /api/user/auth-tokens` or `GET /api/user/auth-tokens/:jti`.
- Verification runs through `@fastify/jwt`'s `request.jwtVerify()` plus the `trusted` hook, which checks `WHERE jti = ${decodedToken['jti']}` without also checking `owner_id`.
- `createJWTToken` spreads `user` into the signed payload, which leaks mutable `note` and `protect` fields into the unencrypted base64url JWT body.
- On the client, `src/client/components/auth-token/auth-token-manage-create.js` renders the token once from component `useState` and does not persist it to `localStorage`, but clicking Hide does not call `createMutation.reset()`, leaving `token` in TanStack Query's in-memory `MutationCache` until garbage collection or reload.
- Other plaintext tokens exist outside `auth_tokens`:
  - `users.email_verify_token`, `users.pending_email_update_token`, and `users.password_reset_token` (`migrations/010.do.account-email-actions.sql`) are generated inside PostgreSQL via `encode(gen_random_bytes(32), 'hex')` (`src/routes/api/user/email/email-confirm-tokens.js`, `src/routes/api/user/password/password-reset-token.js`), stored in plaintext, returned via `RETURNING`, and compared in JS using `!==` (`verify-email-confirm-handler.js`, `verify-email-update-handler.js`, `post-password.js`).
  - Both resend flows (`resend-account-confirmation.js`, `resend-pending-confirmation.js`) already overwrite the stored token with a fresh token on each resend, so hashing does not change user-facing behavior.
  - `post-password.js` omits `userId` from `required` and accesses `user.password_reset_token` without checking whether `user` is defined.
  - `podcast_feeds.token` (`migrations/004.do.add-random-bytes-to-podcast-feed.sql`) is stored in plaintext and repeatedly returned in feed detail and RSS/JSON responses for podcast client capability URLs.

## Decisions to Iterate On

1. **Table layout: extend `auth_tokens` vs. separate `api_keys` table**
   - **Option A (extend `auth_tokens`)**: Add nullable `token_hash` (unique partial index where `token_hash is not null`) and `token_prefix` columns to `auth_tokens`.
     Keeps existing Account UI, pagination, `note`/`protect` editing, bulk delete, and stale-token cleanup working with minimal surface-area churn.
   - **Option B (separate `api_keys` table)**: Keep `auth_tokens` strictly for browser/passkey sessions and move API keys to their own table and `/api/user/api-keys` endpoints.
     Cleaner domain boundary if we later want scopes, per-key expiration, or different rate limits, at the cost of a new UI section and route family.
   - *Tentative lean*: Option A for fast, low-risk rollout, or Option B if API key scopes/expiration are planned soon.

2. **Key format & prefix**
   - Use a recognizable prefix + 32 bytes (256 bits) of `crypto.randomBytes` encoded as base64url or hex, e.g. `bc_ak_<43-char-base64url>` (total ~49 chars).
   - Store a non-secret display prefix (e.g. first 12 characters such as `bc_ak_a1B2c3`) so users can correlate a key in their scripts with the row in the Account UI without exposing enough entropy to weaken the key.
   - A fixed prefix also enables clean dispatch during auth verification (Bearer token starts with `bc_ak_` -> hash lookup; otherwise -> JWT verify) and works well with secret scanners.

3. **Hash function**
   - **Option A (plain SHA-256)**: `crypto.createHash('sha256').update(rawKey).digest('hex')` (or `bytea`).
     Standard for 256-bit random tokens because brute-force preimage attacks are infeasible even without a pepper, and verification never breaks if an env secret rotates.
   - **Option B (HMAC-SHA-256 with dedicated `API_KEY_PEPPER`)**: Adds defense against offline dictionary guessing (irrelevant for 256-bit CSPRNG keys) at the cost of managing another required env var and pepper rotation.
   - *Tentative lean*: Option A (SHA-256 over 256 bits of CSPRNG entropy), stored as `bytea` or lowercase hex `text` with a `UNIQUE` index.

4. **Migration path for existing `source = 'api'` JWTs**
   - **Option A (dual-support transition)**: New `POST /api/user/auth-tokens` calls issue hashed opaque keys (`token_hash` populated), while existing `source = 'api'` rows with `token_hash IS NULL` continue to authenticate via JWT until revoked, expired, or explicitly retired in a later migration.
   - **Option B (hard cutover)**: Immediately reject `source = 'api'` JWTs (or delete `source = 'api'` rows on deploy) and require users to mint new hashed keys.
   - *Tentative lean*: Option A with a visible badge/notice on legacy JWT API keys in the Account UI so active scripts/Shortcuts do not break unexpectedly.

5. **Privileges & expiration**
   - Decide whether API keys should support an optional `expires_at` column now (nullable for non-expiring keys, or mandatory max lifetime).
   - Decide whether API keys should be prevented from minting or deleting other auth tokens, or retain parity with the current `create-auth-token.test.js` contract where an API token can call `/api/user/auth-tokens`.

6. **Email & password reset token column strategy**
   - **Option A (hash in place + rename to `*_token_hash`)**: Hash existing non-null `email_verify_token`, `pending_email_update_token`, and `password_reset_token` values in the SQL migration using `pgcrypto` (`encode(digest(col, 'sha256'), 'hex')`) and rename the columns to `email_verify_token_hash`, `pending_email_update_token_hash`, and `password_reset_token_hash`.
     In-flight emails sent before deploy keep working seamlessly, and the column rename makes the schema self-documenting and prevents accidentally mixing plaintext and hashed values.
   - **Option B (hash in place, keep existing column names)**: Same `pgcrypto` backfill without renaming columns.
     Slightly smaller SQL diff, but less explicit in queries and schema dumps.
   - *Tentative lean*: Option A, updating `email_verify_token`, `pending_email_update_token`, and `password_reset_token` together because they share the same 64-char hex format and verification pattern.

7. **Podcast feed tokens (`podcast_feeds.token`)**
   - Currently stored in plaintext and returned on every `GET /api/feeds/:feed/details` and `GET /api/feeds/default-feed/details` call, with no rotation mechanism in `put-feed.js`.
   - `src/routes/api/feeds/_feed/get-feed.js` already prefers `feedTokenUser?.token` (the incoming Basic Auth password) when building `feed_url` and episode enclosure URLs, and `src/routes/api/feeds/_feed/episode/_episode/routes.js` already supports JWT cookie auth.
   - See the dedicated [Podcast Feed Tokens Brainstorm](#7-podcast-feed-tokens-brainstorm--options) section below to choose between Option 1 (`feed_tokens` table), Option 2 (single hashed token + regenerate), and Option 3 (encrypted at rest + rotate).

## Proposed Implementation Plan (Assuming Option A + Dual Support)

### 1. Database Migration (`migrations/031.do.hash-api-keys-and-email-tokens.sql` + undo)

- `auth_tokens`:
  - Add nullable `token_hash text` (or `bytea`) so `web`/`passkey` sessions and legacy API JWTs remain valid.
  - Add nullable `token_prefix text` with `check (char_length(token_prefix) <= 16)` for a short non-secret display hint.
  - Add unique partial index `create unique index idx_auth_tokens_token_hash on auth_tokens(token_hash) where token_hash is not null;`.
  - Keep `jti` as the stable UUID row identifier used by management routes (`GET/PUT/DELETE /api/user/auth-tokens/:jti`) and pagination cursors (`idx_auth_tokens_pagination`) so external management IDs never expose or depend on the key hash.
- `users`:
  - Hash any in-flight non-null tokens using `pgcrypto` (already enabled in `migrations/001.do.sql`):
    - `email_verify_token = encode(digest(email_verify_token, 'sha256'), 'hex')`
    - `pending_email_update_token = encode(digest(pending_email_update_token, 'sha256'), 'hex')`
    - `password_reset_token = encode(digest(password_reset_token, 'sha256'), 'hex')`
  - Rename columns to `email_verify_token_hash`, `pending_email_update_token_hash`, and `password_reset_token_hash` (if Option A is chosen).
- Add column comments matching `migrations/016.do.column-comments.sql` conventions.

### 2. Token Generation & Hashing Utilities (`src/lib/tokens.js` + unit tests)

- Implement pure helpers using `node:crypto`:
  - `hashToken(rawToken)` -> returns lowercase SHA-256 hex digest.
  - `verifyTokenHash(rawToken, storedHash)` -> hashes `rawToken` and compares 32-byte digest buffers via `crypto.timingSafeEqual` (returning `false` on null/empty/malformed input without throwing).
  - `generateApiKey()` -> returns `{ rawKey, tokenHash, tokenPrefix }` using `crypto.randomBytes(32).toString('base64url')` and `API_KEY_PREFIX` (e.g. `'bc_ak_'`).
  - `isApiKey(token)` -> checks prefix and expected format/length before touching Postgres.
  - `generateOneTimeToken()` -> returns `{ rawToken, tokenHash }` where `rawToken` is `crypto.randomBytes(32).toString('hex')` (preserving the existing 64-character hex wire/email/URL schema constraint).
- Never log `rawKey` or `rawToken` or include them in error messages.

### 3. Authentication & Verification (`src/plugins/api/jwt.js` / `src/plugins/api/auth.js`)

- Update `fastify.verifyJWT` (or introduce a unified bearer/session verifier invoked by `verifyJWT` so existing route `preHandler` wiring stays intact):
  - Inspect `request.headers.authorization` for `Bearer <token>`.
  - If `isApiKey(token)`:
    - Compute `tokenHash = hashApiKey(token)`.
    - Query `auth_tokens` joined with `users` by `token_hash = ${tokenHash}` to load `jti`, `owner_id`, `username`, and `(last_seen < now() - interval '24 hours') as needs_update`.
    - Populate `request.user = { id: row.owner_id, username: row.username, jti: row.jti }`, bind logger fields, and run the existing fire-and-forget `last_seen` / `user_agent` / `ip` update.
    - Reject with 401 if not found (and record OTel metrics).
  - Otherwise, fall through to `request.jwtVerify()` for cookie sessions and legacy JWT API keys.
- Harden existing JWT handling in `src/plugins/api/jwt.js` (superseding `tenant-isolation/01-token-ownership` / PR #965 so this work lands cleanly ahead of the multi-tenant isolation stack):
  - Scope the `trusted` lookup to `WHERE jti = ${decodedToken['jti']} AND owner_id = ${decodedToken['id']}` and scope the async `last_seen` update to `WHERE jti = ${token.jti} AND owner_id = ${token.owner_id}`.
  - Carry over the runtime integration test from `37adb20e` in `src/test/runtime/app.integration.test.js` verifying a JWT stops authenticating if its `auth_tokens` row no longer belongs to that user.
  - Sign only `{ id: user.id, username: user.username, jti }` in `createJWTToken` instead of spreading `note` and `protect` into the JWT payload.
- Keep pre-auth token lookup queries isolated in narrow helper functions so Phase 3 of `plans/multi-tenant-isolation.md` can wrap them in `SECURITY DEFINER` functions for RLS without reworking auth logic.

### 4. API Routes & Schemas (`src/routes/api/user/auth-tokens/`)

- Update `POST /api/user/auth-tokens` (`create-auth-token.js`):
  - Generate `{ rawKey, tokenHash, tokenPrefix }` instead of calling `reply.createJWTToken`.
  - Insert `(owner_id, user_agent, ip, note, protect, source, token_hash, token_prefix)` into `auth_tokens` with `source = 'api'`.
  - Return `{ token: rawKey, auth_token }` with `Cache-Control: no-store`.
- Update `schema-auth-token-read.js`, `auth-token-base.js`, `get-auth-tokens-query.js`, and `get-single-auth-token-query.js`:
  - Expose `token_prefix` (`string | null`) on read responses.
  - Never select or return `token_hash` in any API response schema or query.
- Update `POST /api/logout` (`src/routes/api/logout/routes.js`) only if needed—it remains cookie/JWT-focused and unaffected by opaque API keys.

### 5. Client UI & Ephemeral State Hardening (`src/client/components/auth-token/`)

- Update `src/client/components/auth-token/auth-token-manage-create.js`:
  - Call `createMutation.reset()` inside `handleHideNewToken` and in a `useEffect` cleanup on unmount so the plaintext key is evicted from TanStack Query's in-memory `MutationCache` as well as Preact state.
  - Remove or fix the copy-pasted `console.log('copied feed to clipboard')` on line 73.
  - Keep the read-only input + Copy + Hide UX and one-time warning copy.
- Update `src/client/components/auth-token/auth-token-view.js`:
  - Display `token_prefix` (e.g. `bc_ak_a1B2c3…`) when present so users can identify keys easily alongside `note` and `jti`.
  - Optionally show a subtle legacy indicator for `source === 'api'` tokens with `token_prefix === null` during the transition period.
- Update `src/client/docs/account/auth-tokens/README.md` to document the key prefix format and one-time display behavior.

### 6. Hash Email Verification, Pending Email Update, and Password Reset Tokens

- Replace SQL-side `gen_random_bytes(32)` generation in `src/routes/api/user/email/email-confirm-tokens.js` and `src/routes/api/user/password/password-reset-token.js` with `generateOneTimeToken()` from `src/lib/tokens.js` so PostgreSQL never sees raw tokens (even in query parameters, `RETURNING`, or WAL).
- Update all token-issuing routes to store `tokenHash` and email `rawToken`:
  - `src/routes/api/register/routes.js` (`email_verify_token_hash`)
  - `src/routes/api/user/email/post-email.js` (`pending_email_update_token_hash`)
  - `src/routes/api/user/email/resend-account-confirmation.js` (`email_verify_token_hash`)
  - `src/routes/api/user/email/resend-pending-confirmation.js` (`pending_email_update_token_hash`)
  - `src/routes/api/user/password/reset-password.js` (`password_reset_token_hash`)
- Update `src/routes/api/user/email/delete-email.js` to clear `pending_email_update_token_hash`.
- Update all token-verifying handlers to use `verifyTokenHash(token, storedHash)` and clear the `*_token_hash` columns on success:
  - `src/routes/api/user/email/verify-email-confirm-handler.js`
  - `src/routes/api/user/email/verify-email-update-handler.js`
  - `src/routes/api/user/password/post-password.js` (also add `userId` to `required` and guard against `!user` so missing/unknown users return `403` instead of throwing a `500` `TypeError`).

### 7. Podcast Feed Tokens Brainstorm & Options

Podcast apps and cloud podcast crawlers (Overcast, Pocket Casts, Apple Podcasts, etc.) poll RSS feeds indefinitely without interactive refresh, and users often subscribe on multiple devices over time.
Because `get-feed.js` already echoes the incoming Basic Auth password (`feedTokenUser?.token`) into generated `feed_url` and enclosure URLs, podcast-client fetches do not actually need a plaintext token stored in Postgres.

#### Option 1: Per-client hashed `feed_tokens` table (recommended)

- Add a `feed_tokens` table (`id`, `feed_id`, `owner_id`, `token_hash`, `token_prefix`, `note`, `created_at`, `updated_at`, `last_seen`, `user_agent`, `ip`) using the same SHA-256 hashing pattern and `src/lib/tokens.js` helpers as API keys.
- Replace the permanently visible URL box in `src/client/components/feed-header/feed-display.js` with a **"Create subscription URL"** flow (with an optional label such as `"Overcast"` or `"Apple Podcasts"`) that displays `https://<userId>:<token>@<host>/api/feeds/<feedId>` once and clears it on Hide/unmount.
- Allow multiple active tokens per feed so subscribing on a second device or new phone never breaks existing podcast apps.
- Support revoking individual tokens and show per-client metadata (`last_seen`, `user_agent`, `ip`) so users can spot active podcast crawlers or stale subscriptions.
- Backfill existing `podcast_feeds.token` rows into `feed_tokens` during migration using `pgcrypto` (`encode(digest(token, 'sha256'), 'hex')`, labeled `"Default"`) so existing subscribers continue working without re-subscribing, then drop `podcast_feeds.token`.
- Update `src/routes/api/feeds/_feed/autohooks.js` to hash the incoming Basic Auth password and look up `(feed_id, owner_id, token_hash)` in `feed_tokens` (updating `last_seen`, `user_agent`, and `ip` asynchronously like `auth_tokens`).
- For JWT/cookie-authenticated browser requests to `GET /api/feeds/:feed`, omit `userId:token@` from `feed_url` and enclosure URLs so the browser session cookie authenticates episode playback directly.
- If `feed_tokens` ships before `tenant-isolation/02-schema-integrity`, add `feed_tokens` to that stack's composite `(owner_id, feed_id)` FK and Phase 3 RLS coverage.

#### Option 2: Single hashed token per feed + regenerate flow

- Hash `podcast_feeds.token` in place to `podcast_feeds.token_hash` via `pgcrypto` so existing subscribers keep working.
- Show the full subscription URL only once on feed creation or when the user clicks **"Regenerate feed URL"** (which overwrites `token_hash` and invalidates the previous URL).
- Smallest schema and UI footprint, but subscribing on a second device later forces rotating the URL and re-subscribing in every existing podcast app.

#### Option 3: Encrypted at rest (AES-256-GCM) + rotate button

- Keep the current single always-copyable URL UX on `/feed/`, but encrypt `podcast_feeds.token` using an application secret (`FEED_TOKEN_ENCRYPTION_KEY`) with AES-256-GCM, a random IV, and `feed_id`/`owner_id` as AAD.
- Add a **"Rotate feed URL"** endpoint so leaked URLs can be revoked without deleting the feed.
- Protects against raw database or backup dumps, but tokens remain recoverable if both Postgres and app environment secrets are compromised, and key rotation requires envelope/key-version management.

#### Cross-cutting feed token notes (apply to any option)

- **Keep HTTP Basic Auth (`userId:token@`) over path/query capability URLs**: Basic Auth keeps the token in the `Authorization` header instead of request URLs, avoiding leakage in proxy, CDN, and access logs.
- **Stop returning raw `token` in `feedReadProps`**: `src/routes/api/feeds/schemas/feed-base.js` currently returns both `token` and `feed_url` on normal `GET` responses; with Option 1 or Option 2, neither needs to be exposed outside one-time creation/regeneration responses.
- **Episode-scoped signed URLs (optional future hardening)**: RSS `<enclosure>` tags currently embed the full feed token.
  Signing enclosure URLs per `(feedId, episodeId)` with HMAC would prevent a leaked episode URL from reading the entire feed, though signatures would need to be non-expiring (or tied to a token/feed key version) because podcast apps often cache RSS items for months before downloading old episodes.

## Risks & Edge Cases

- **Backward compatibility**: Any existing user scripts, Apple Shortcuts, or tests sending legacy JWT Bearer tokens will keep working if dual-support is enabled; a future cleanup step is needed if we want to fully retire JWT-based API keys.
- **Caching / proxy leakage**: `POST /api/user/auth-tokens` should explicitly send `Cache-Control: no-store` so intermediaries and browsers never cache the one-time response body.
- **Log & telemetry leakage**: Verify `src/config/logger-options.js`, OpenTelemetry HTTP instrumentation, and Sentry scrubbing do not log `Authorization` headers or response bodies.
- **Test helpers**: `src/routes/api/user/auth-tokens/auth-tokens-test-utils.js` and route tests currently authenticate with the JWT returned by `/api/register` or `/api/login` and test that created tokens work as `Bearer` tokens and mark `is_current = true`; those assertions must continue passing with opaque hashed keys.
- **Migration sequencing with `multi-tenant-isolation`**: `origin/tenant-isolation/02-schema-integrity` through `04-search-indexes` currently use `migrations/033`–`046`, so landing this work first using `031` (and `032` if `feed_tokens` is included) avoids renumbering that stack, and `01-token-ownership` can be dropped from it once this merges.
- **One-way migration rollback**: Because SHA-256 is irreversible, `migrations/031.undo.*` cannot restore pre-existing plaintext email/reset tokens; rolling back should rename the columns back and `NULL` out hashed email/reset tokens (forcing users with in-flight links to click resend) rather than leaving hashes in plaintext columns.
- **Timing / invalidation**: Hashing before a unique-index lookup in Postgres avoids leaking API key prefixes via string-comparison timing, `crypto.timingSafeEqual` protects email/reset token comparisons, and deleting an `auth_tokens` row immediately revokes the key with no cache staleness.

## Verification Checklist

- Run `pnpm run test:tsc` and `pnpm run test:eslint` after changes.
- Run unit tests for `src/lib/tokens.test.js` (entropy/format, deterministic hashing, `verifyTokenHash` constant-time behavior and malformed input handling, API key prefix validation).
- Run auth-token integration tests:
  - `node --test --test-reporter=dot src/routes/api/user/auth-tokens/**/*.test.js`
  - Verify DB row stores only `token_hash` (not `rawKey`), `token_hash` is never returned by `GET` endpoints, raw key works with `Authorization: Bearer <key>`, sets `is_current: true`, updates `last_seen`, and fails with `401` immediately after `DELETE`.
  - Verify legacy JWTs still work (if dual-support is chosen) and `trusted` rejects mismatched `owner_id`.
- Run email verification and password reset tests (and add coverage if missing):
  - Verify `register`, `post-email`, `resend-account-confirmation`, `resend-pending-confirmation`, and `reset-password` store only SHA-256 hashes in `users` (never the emailed raw token).
  - Verify `POST /api/user/email::verify` (both `update: false` and `update: true`) and `POST /api/user/password` accept the emailed raw token, reject wrong/expired tokens, reject the raw hash if submitted directly, and clear the hash on success.
  - Verify `POST /api/user/password` handles unknown `userId` cleanly without a `500`.
- Run Playwright account tests (`pnpm run test:playwright`) to confirm create -> copy -> hide clears both UI and `MutationCache`, and page reload never shows the key again.
- Run full suite (`pnpm test`) before finalizing.
