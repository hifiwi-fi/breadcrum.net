# Two-Factor Authentication (2FA) Plan

## Status

Draft proposal on `plan/2fa`.
No implementation changes have been made yet.
This document outlines the database schema, cryptography, API routes, login and account UX, recovery/reset flows, and open decisions for adding TOTP-based 2FA with configurable passkey enforcement and an explicit passkey login button.

## Goals

- Add optional RFC 6238 TOTP two-factor authentication with QR code enrollment, manual secret entry, and single-use backup codes.
- Let users choose on each passkey whether that passkey requires 2FA or not.
- Keep `/login` simple with a single always-visible optional 2FA / backup code field instead of a multi-step login flow.
- Stop auto-prompting for passkeys on `/login` page load and replace conditional mediation with an explicit "Sign in with Passkey" button.
- Support safe self-service management (setup, authenticator rotation, backup code regeneration, disable) and lockout recovery (admin reset and optional delayed email recovery).
- Preserve compatibility with existing API tokens, bookmarklet tokens, and podcast feed tokens.

## Login Screen UX

### Always-Visible Optional 2FA Field

Keep `/login` (`src/client/login/client.js`) as a single form with three inputs:

1. `Email or Username` (`name="user"`, `autocomplete="username"` — remove `webauthn` since conditional mediation is removed).
2. `Password` (`name="password"`, `autocomplete="current-password"`).
3. `2FA or Backup Code (optional)` (`name="totp_code"`, `type="text"`, `inputmode="text"`, `autocomplete="one-time-code"`, `autocorrect="off"`, `autocapitalize="off"`, `spellcheck="false"`).

Use `type="text"` and `inputmode="text"` rather than `inputmode="numeric"` so users can type or paste both 6-digit TOTP codes and alphanumeric backup codes.
Help text under the field should note that it can be left blank unless 2FA is enabled.
Password managers (1Password, Apple Passwords, Bitwarden, KeePassXC) will fill username, password, and TOTP into the single form in one step without needing a second screen.

### Explicit Passkey Login Button

Remove the `useEffect` in `src/client/login/client.js` that calls `tryConditionalMediation()` on page load.
Add a separate `Sign in with Passkey` button (`type="button"`) in the login UI (rendered when `client.isAvailable()` is true after hydration, or disabled with a short note when WebAuthn is unavailable).

Clicking `Sign in with Passkey`:

1. Sets `passkeyAuthInProgress = true` and clears prior errors.
2. Fetches a fresh challenge from `GET /api/user/passkeys/authenticate/challenge`.
3. Calls `client.authenticate({ challenge, userVerification: 'required' })` (modal prompt, without `autocomplete: true`).
4. Reads the current value of the always-visible `totp_code` input (if non-empty) and submits `{ authentication: { ...authentication, challenge }, code }` to `POST /api/user/passkeys/authenticate/verify`.
5. If the user's passkey does not require 2FA, the server issues the JWT session immediately.
6. If the passkey requires 2FA and `code` is valid, the server issues the JWT session immediately.
7. If the passkey requires 2FA and `code` is missing or invalid, the server returns `401` with a clear message telling the user to enter their 2FA or backup code in the field and try again, and the client focuses the 2FA input.

Because the passkey signature has already proven credential ownership in step 7, telling the user that a 2FA code is required does not leak password validity or enumerate accounts.
If avoiding a second biometric prompt when a user forgets to fill in the 2FA field beforehand becomes desirable later, the server could optionally return a short-lived Redis-backed `passkey_verified_token` on step 7; however, keeping it stateless (enter code, click button again) is simpler and matches the single-screen goal.

## Passkey 2FA Setting

Keep passkey 2FA enforcement simple with a single boolean column on each passkey:

- `passkeys.require_2fa` (`boolean not null default false`).
- When a user has 2FA enabled, password logins always require 2FA, and passkey logins require 2FA only if that passkey has `require_2fa = true`.
- When a user does not have 2FA enabled, `require_2fa` has no effect.

### Effective Enforcement Matrix

| User `totp_enabled` | Login Method | `passkeys.require_2fa` | 2FA Required? |
| --- | --- | --- | --- |
| `false` | Password | n/a | No |
| `false` | Passkey | any | No |
| `true` | Password | n/a | Yes |
| `true` | Passkey | `false` | No |
| `true` | Passkey | `true` | Yes |

Disabling or resetting 2FA sets `passkeys.require_2fa = false` for all of that user's passkeys so re-enabling 2FA later starts from a clean state.

## Database Schema

Add migration `migrations/031.do.add-two-factor-auth.sql` and matching `migrations/031.undo.add-two-factor-auth.sql` using lowercase SQL keywords and column comments on every table and column.

### Passkeys Column

```sql
alter table passkeys
  add column require_2fa boolean not null default false;
```

### Dedicated 2FA Tables

Keeping TOTP material and backup codes in dedicated tables avoids bloating `users` queries and ensures secrets are never accidentally included in `select *` or user serialization paths.

```sql
create table user_totp (
  user_id uuid primary key references users(id) on delete cascade,
  secret_encrypted text not null,
  last_used_step bigint,
  enabled_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create trigger set_timestamp_user_totp
before update on user_totp
for each row
execute procedure trigger_set_timestamp();

create table user_2fa_backup_codes (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  code_hash text not null,
  used_at timestamptz,
  created_at timestamptz not null default now()
);

create index idx_user_2fa_backup_codes_user_unused
  on user_2fa_backup_codes (user_id)
  where used_at is null;
```

Notes on schema integrity:

- `user_totp` has a row if and only if TOTP 2FA is currently active for that user (pending enrollment secrets live in Redis with a TTL until confirmed).
- `last_used_step` stores the 30-second TOTP counter (`Math.floor(Date.now() / 30000)`) of the last accepted TOTP code to block replay within the ±1 step clock-skew window.
- `on delete cascade` ensures deleting a user cleans up `user_totp` and `user_2fa_backup_codes` automatically, matching test cleanup expectations.
- `getUserQuery` (`src/routes/api/user/user-query.js`) can left-join `user_totp` (never selecting `secret_encrypted`) to expose `totp_enabled` (`boolean`) on `GET /api/user`, with detailed status (`enabled_at`, `backup_codes_remaining`) on `GET /api/user/2fa`.

## Cryptography, TOTP, QR Codes, and Backup Codes

### Storage Model: Hash-Only vs. Encrypted at Rest

- **Backup codes are stored strictly hash-only**: Each backup code is a static one-time token compared directly against user input, so plaintext backup codes are never stored in Postgres or Redis.
- **TOTP shared secrets cannot be stored hash-only**: RFC 6238 TOTP computes `HMAC-SHA1(secret, floor(unix_time / 30))` every 30 seconds, so the server must recover the raw shared secret bytes to verify each rotating 6-digit code.
- **Defense in depth for TOTP secrets**: Encrypt secrets at the application layer with AES-256-GCM using a dedicated versioned key ring in Fly/env secrets (`TOTP_ENCRYPTION_KEYS`), separate from `JWT_SECRET` and `COOKIE_SECRET`, with a fresh random 12-byte IV per write and domain-separated AAD bound to `user_id`.
- **Database and process isolation**: Keep TOTP secrets in a dedicated `user_totp` table that general `users` queries never read (only checking row existence for `totp_enabled`), and keep `TOTP_ENCRYPTION_KEYS` scoped to `auth.env-schema.js` so `APP_ROLE=worker` processes never receive or require it.
- **No plaintext caching and prompt cleanup**: Never cache decrypted TOTP secrets in memory or Redis, encrypt pending setup secrets before storing them in Redis, and zero out decrypted secret `Buffer` instances (`secretBuf.fill(0)`) in a `finally` block immediately after verification.

### TOTP Implementation (`src/resources/two-factor/`)

- Implement RFC 6238 / RFC 4226 TOTP and RFC 4648 Base32 encoding directly using Node.js `node:crypto` (`createHmac('sha1', ...)`, `randomBytes(20)` for 160-bit secrets, `timingSafeEqual`).
- Parameters: `SHA1`, `6` digits, `30`-second step, clock-skew window of `±1` step (`-1`, `0`, `+1`).
- Generate standard `otpauth://` URIs: `otpauth://totp/Breadcrum:${encodeURIComponent(username)}?secret=${base32Secret}&issuer=Breadcrum&algorithm=SHA1&digits=6&period=30` (using `fastify.config.HOST` or `Breadcrum` as issuer).
- Validate directly against RFC 4226 and RFC 6238 test vectors in unit tests.
- Enforce replay protection atomically in Postgres:
  `update user_totp set last_used_step = ${matchedStep} where user_id = ${userId} and (last_used_step is null or last_used_step < ${matchedStep}) returning user_id`.

### Secret Encryption at Rest and Key Rotation

- Encrypt raw 20-byte TOTP secrets with AES-256-GCM before storing in `user_totp.secret_encrypted` or in Redis pending-setup entries (`totp:setup:<userId>`).
- Format: `<key-version>:<base64url-iv>:<base64url-tag>:<base64url-ciphertext>` (for example `v1:<iv>:<tag>:<ciphertext>`) using a random 12-byte IV per write.
- Bind domain-separated Additional Authenticated Data (AAD) to every ciphertext:
  - Active Postgres rows use `totp:<user_id>` so a ciphertext cannot be transplanted to another user.
  - Pending Redis setup entries use `totp-setup:<user_id>` so a pending setup ciphertext cannot be replayed directly into `user_totp`.
- Support versioned key rotation from day one via `TOTP_ENCRYPTION_KEYS` in `src/plugins/api/auth.env-schema.js` (co-located with auth config, composed by `src/config/env-schema.js`, and auto-generated for dev in `src/scripts/api/generate-default-env.js`).
- Value format: comma-separated `<version>:<64-hex-chars>` entries (for example `v1:<64-hex>` initially, or `v2:<64-hex>,v1:<64-hex>` during rotation), where the first entry is the active encryption key for all new writes and every entry is available for decryption by its version prefix.
- Fail startup validation if `TOTP_ENCRYPTION_KEYS` is malformed, has duplicate version IDs, or contains keys that are not 32 bytes.
- Support seamless key rotation without invalidating users' authenticator apps: during a rotation window, new enrollments and optional lazy re-encryption on successful verification (or a dedicated maintenance script in `src/scripts/`) re-encrypt rows with the active key version before retiring the old key.

### QR Code Generation

- Generate the QR code locally on the server when `POST /api/user/2fa/setup` runs, never calling any external QR API.
- Add one small, pure-JS ESM QR dependency (for example `uqr` or `qrcode`) to render an SVG string and return it as a `data:image/svg+xml;base64,...` data URI alongside `secret` (Base32) and `otpauth_uri`.
- `src/plugins/api/helmet.js` already allows `img-src: ['*', 'data:']`, so the client can render `<img src="${qrDataUri}" alt="Scan this QR code with your authenticator app" />` without `dangerouslySetInnerHTML`, CSP changes, or extra browser bundle weight.
- Always render the manual Base32 secret (formatted in 4-character groups) with a copy button next to the QR code for accessibility and password-manager entry.

### Backup Codes (Hash-Only)

- Generate 10 single-use codes per set.
- Format: 10 characters from an unambiguous Crockford-style alphabet (`ABCDEFGHJKLMNPQRSTUVWXYZ23456789`, excluding `0/O/1/I`) displayed as `XXXXX-XXXXX` (50 bits of entropy per code).
- Normalize user input on verification by uppercasing and stripping spaces and hyphens.
- Store strictly hash-only in `user_2fa_backup_codes.code_hash` using `crypto.scrypt` with a random 16-byte per-code salt (format `scrypt$N=16384$r=8$p=1$<base64url-salt>$<base64url-hash>`) and verify with `timingSafeEqual`.
- Because backup code hashing uses salted `scrypt` rather than `TOTP_ENCRYPTION_KEYS`, backup codes remain unrecoverable even if both the database and encryption keys are exposed, and they never break across `TOTP_ENCRYPTION_KEYS` rotations.
- Since backup-code verification only runs when the submitted code is not a 6-digit TOTP code and is rate-limited to 5 failed attempts per 5 minutes per user, verifying up to 10 unused codes stays fast and immune to CPU exhaustion.
- Consume a matched backup code atomically:
  `update user_2fa_backup_codes set used_at = now() where id = ${codeId} and user_id = ${userId} and used_at is null returning id`.
- Send an email notification whenever a backup code is used, including the remaining unused count.

### Shared Verification Helper

Put verification in a shared module (`src/resources/two-factor/verify-second-factor.js`) used by both `/api/login` and `/api/user/passkeys/authenticate/verify`:

1. Check per-user 2FA failure rate limit in Redis (for example, max 5 failed attempts per 5 minutes per `user_id` -> `429 Too Many Requests`).
2. Normalize the submitted `code` (trim, strip spaces/hyphens).
3. If normalized input is 6 ASCII digits, verify TOTP against `user_totp` and update `last_used_step`.
4. Otherwise, if normalized input matches the 10-character backup code shape, verify against unused rows in `user_2fa_backup_codes` and mark used atomically.
5. On failure, increment the per-user Redis failure counter and return `{ ok: false }`.
6. On success, clear the per-user Redis failure counter and return `{ ok: true, method: 'totp' | 'backup_code', remainingBackupCodes }`.

## API Design

All new routes follow Fastify JSON Schema conventions (`as const @satisfies {JSONSchema}`, `additionalProperties: false`, required `nullable: true` fields, explicit `reply.code().send()`).

### Updated Existing Routes

1. **`POST /api/login`** (`src/routes/api/login/routes.js`)
   - Add per-route rate limiting (currently only uses global defaults), e.g., `max: 10, timeWindow: '1 minute'`.
   - Accept optional `code` (string, maxLength 32, trimmed; empty string treated as omitted) in the request body alongside `user` and `password`.
   - After verifying password, check if the user has a `user_totp` row.
   - If 2FA is enabled: require a valid TOTP or backup code via `verifySecondFactor()`; if missing or invalid, return `401`.
   - Return `201` with `{ user, token }` on success (note: check `user.disabled` behavior stays consistent with existing login contract).

2. **`POST /api/user/passkeys/authenticate/verify`** (`src/routes/api/user/passkeys/authenticate/post-verify.js`)
   - Extend `schemaPasskeyAuthenticateVerifyBody` with optional `code` (string, maxLength 32).
   - Select `require_2fa` on the matched `passkeys` row and check whether the user has an active `user_totp` row.
   - Determine `needs2fa = hasTotp && storedPasskey.require_2fa`.
   - If `needs2fa`, verify `code` via `verifySecondFactor()` *after* verifying the WebAuthn signature (and before issuing the JWT).
   - If missing/invalid, return `401` with an actionable error message (`Two-factor authentication code is required for this passkey` / `Invalid two-factor authentication code`).
   - Note on challenge consumption: because WebAuthn challenges are single-use (`verifyAndConsumeChallenge`), the client will naturally fetch a fresh challenge on retry when the user enters their code and clicks `Sign in with Passkey` again.

3. **`GET /api/user/passkeys`, `GET/PATCH /api/user/passkeys/:id`, and `POST /api/user/passkeys/register/verify`**
   - Include `require_2fa` (`boolean`) in `passkeyProps` and `schemaPasskeyRead`.
   - Allow `PATCH /api/user/passkeys/:id` to update `name`, `require_2fa`, or both (`minProperties: 1` instead of requiring `name`).
   - Optionally allow `require_2fa` boolean on `POST /api/user/passkeys/register/verify` (defaults to `false`).

4. **`GET /api/user`** (`src/routes/api/user/get-user.js`)
   - Expose `totp_enabled` (`boolean`) on `schemaUserRead` / `fullSerializedUserProps`.

### New User 2FA Routes (`src/routes/api/user/2fa/`)

All endpoints require `preHandler: fastify.auth([fastify.verifyJWT])` (and tight rate limits on verification/mutation routes).

| Method & Path | Purpose | Request Body | Response |
| --- | --- | --- | --- |
| `GET /api/user/2fa` | Read 2FA status | — | `200`: `{ enabled, enabled_at, backup_codes_remaining, backup_codes_total }` |
| `POST /api/user/2fa/setup` | Start enrollment or authenticator rotation; stores pending encrypted secret in Redis (`totp:setup:<userId>`, 10 min TTL) | `{}` (or `{ mode: 'enroll' \| 'rotate' }`) | `200`: `{ secret, otpauth_uri, qr_data_uri, expires_at }` |
| `POST /api/user/2fa/confirm` | Confirm enrollment (or atomic rotation) using a code from the new authenticator | `{ code, current_code? }` (`current_code` required when rotating an already-enabled authenticator) | `201`: `{ enabled: true, backup_codes: string[] }` (backup codes returned once on initial enroll, or optionally regenerated on rotate) |
| `POST /api/user/2fa/backup-codes/regenerate` | Invalidate old backup codes and issue 10 new ones | `{ code }` (valid current TOTP code) | `201`: `{ backup_codes: string[] }` (returned once) |
| `POST /api/user/2fa/disable` | Disable 2FA, delete secret & backup codes, and reset `passkeys.require_2fa` to `false` | `{ code, revoke_other_sessions? }` (valid TOTP or backup code) | `200`: `{ enabled: false }` |

Note on `POST /api/user/2fa/setup` and `confirm`:

- Requiring a valid `current_code` (TOTP or backup code) for `disable`, `rotate`, and `backup-codes/regenerate` protects accounts with stolen session cookies and works identically for both password and passkey users (no password required if a user relies on passkeys).
- For initial enrollment (`setup` -> `confirm`), confirm requires proving possession of the new authenticator via a valid 6-digit code so a user cannot accidentally lock themselves out with a broken setup.
- Every state change (`confirm`, `rotate`, `regenerate`, `disable`) sends a security notification email via `fastify.sendEmail()`.

### Admin 2FA Reset Routes (`src/routes/api/admin/users/_id/`)

- Extend `GET /api/admin/users/:id` (`schemaAdminUserRead`) with `totp_enabled`, `totp_enabled_at`, and `backup_codes_remaining` (never the secret or code hashes).
- Add `POST /api/admin/users/:id/2fa/reset` (`preHandler: fastify.auth([fastify.verifyJWT, fastify.verifyAdmin], { relation: 'and' })`):
  - Body: `{ reason?: string, revoke_web_sessions?: boolean }` (default `revoke_web_sessions: true`).
  - Transactionally deletes `user_totp` and `user_2fa_backup_codes`, sets `passkeys.require_2fa = false`, and optionally deletes non-protected `web`/`passkey` rows from `auth_tokens` while keeping `api` tokens intact.
  - Sends a notification email to the user explaining that an administrator reset their 2FA.
  - Returns `200` with updated admin user status.

## Reset and Recovery Flows

1. **Lost authenticator app, still have backup codes**:
   - Sign in on `/login` using a backup code in the always-visible 2FA field.
   - Go to `/account/`, rotate the authenticator (`Reconfigure 2FA`) or disable and re-enable 2FA, and save new backup codes.
2. **Switching to a new phone / authenticator app (still have old authenticator)**:
   - On `/account/`, click `Replace authenticator`, scan the new QR code, enter both the current code and the new code, and atomically swap secrets with zero unprotected gap.
3. **Password reset while 2FA is enabled**:
   - `POST /api/user/password` (`src/routes/api/user/password/post-password.js`) updates the password only and **never** disables 2FA.
   - The user signs in with their new password plus their 2FA or backup code.
4. **Lost both authenticator app AND all backup codes**:
   - **Recommended baseline**: Admin-assisted 2FA reset via `/admin/` (users contact `support@breadcrum.net`, matching the support path already referenced in `src/routes/api/user/password/reset-password.js`).
   - **Optional self-service delayed email recovery** (see Open Decisions below): If self-service recovery is wanted without weakening 2FA to a single compromised email inbox, support a time-delayed reset request (for example, 48-hour waiting period) with an immediate alert email containing a one-click cancellation link and an authenticated cancel button on `/account/`.

## Account and Admin UI

### Account Page (`src/client/account/`)

Add a new `<TwoFactorField />` section (`src/client/account/two-factor/`) right alongside `<PasswordField />` and `<PasskeysField />` in `src/client/account/client.js`, backed by a TanStack Query hook `src/client/hooks/useTwoFactor.js`:

- **When disabled**:
  - Short explanation of TOTP 2FA and an `Enable 2FA` button.
  - Clicking `Enable 2FA` calls `POST /api/user/2fa/setup` and renders the QR `<img>`, copyable manual Base32 key, a 6-digit confirmation input, and `Confirm` / `Cancel` buttons.
  - Upon confirmation, displays the 10 backup codes once inside a prominent panel with `Copy all` and `Download .txt` buttons and an acknowledgement button (`I have saved my backup codes`).
- **When enabled**:
  - Status summary: enabled date and remaining backup codes (`8 of 10 remaining`, highlighted warning when `<= 2`).
  - Actions: `Regenerate backup codes`, `Replace authenticator`, and `Disable 2FA` (each revealing an inline verification input for the current TOTP/backup code, consistent with the inline edit/confirm pattern used in `PasskeyItem` and `PasswordField`).

### Passkeys Section (`src/client/account/passkeys/` & `src/client/components/passkey/passkey-item.js`)

- When 2FA is enabled on the account, show each passkey's `2FA: Required` / `2FA: Not required` status and a `Require 2FA` checkbox in `PasskeyItem` wired to `PATCH /api/user/passkeys/:id`.
- Optionally allow checking `Require 2FA` when registering a new passkey in `PasskeyRegisterForm` while 2FA is enabled (default unchecked).

### Admin Panel (`src/client/admin/`)

- Display 2FA status (`Enabled` / `Disabled` and remaining backup codes) on the admin user view.
- Add a `Reset 2FA` action with a two-step confirmation (matching existing destructive action confirmations) calling `POST /api/admin/users/:id/2fa/reset`.

### Documentation (`src/client/docs/account/`)

- Add `src/client/docs/account/two-factor/README.md` explaining setup, backup codes, passkey 2FA settings, and recovery.
- Update `src/client/docs/account/passkeys/README.md` to reflect the explicit `Sign in with Passkey` button and optional 2FA enforcement.

## Security, Observability, and Operational Notes

- **Rate limiting**: Add strict per-IP rate limiting on `/api/login` and per-user Redis failure counters on all 2FA verification endpoints (`login`, `passkeys/authenticate/verify`, `user/2fa/*`).
- **Logging hygiene**: Never log `code`, `current_code`, `secret`, `secret_encrypted`, `otpauth_uri`, or `backup_codes` in Fastify/Pino logs or Sentry breadcrumbs.
- **Metrics**: Consider adding OpenTelemetry counters in `src/plugins/shared/otel-metrics.js` for 2FA verifications (success/failure by `totp` vs `backup_code`) and 2FA enrollments/disables.
- **Deployment prerequisite**: Production Fly apps (`app` process group; `worker` never needs it) will need `TOTP_ENCRYPTION_KEYS` set via Fly secrets before deploying the migration/release (requires explicit authorization per `AGENTS.md`).
- **Data export exclusion**: If `plan/data-export` lands, ensure `user_totp` and `user_2fa_backup_codes` are listed under explicitly excluded secrets/credentials.

## Testing Plan

1. **Unit tests (`src/resources/two-factor/*.test.js`)**:
   - RFC 4226 / RFC 6238 TOTP test vectors, ±1 clock-skew window, and Base32 round-tripping.
   - AES-256-GCM encryption/decryption round-trip, tampered ciphertext rejection, cross-user AAD rejection, `totp:` vs `totp-setup:` AAD domain separation, versioned key-ring parsing/validation, and `v2,v1` key rotation decryption + re-encryption.
   - Backup code generation format, normalization, salted `scrypt` hashing, and timing-safe matching.
   - QR SVG data URI generation output validity.
2. **API integration tests (`src/routes/api/user/2fa/*.test.js`, `src/routes/api/login/*.test.js`, `src/routes/api/user/passkeys/**/*.test.js`, `src/routes/api/admin/users/**/*.test.js`)**:
   - Full setup -> confirm -> login (TOTP & backup code) -> replay rejection -> backup code single-use consumption -> regenerate -> rotate -> disable lifecycle.
   - Rate-limit lockout after repeated wrong 2FA codes.
   - Passkey authentication across all combinations of `totp_enabled` and `passkeys.require_2fa`.
   - Password reset does not bypass or disable 2FA.
   - Admin 2FA reset clears secret, backup codes, and passkey 2FA flags.
   - Response assertions verifying `GET /api/user` and `GET /api/admin/users/:id` never expose TOTP secrets or backup code hashes.
   - All tests clean up created users via `t.after()` and rely on `on delete cascade`.
3. **Client unit tests (`src/client/login/client.test.js`, `src/client/account/**/*.test.js`)**:
   - Update `src/client/login/client.test.js`: verify page load does NOT fetch `/api/user/passkeys/authenticate/challenge` or call `navigator.credentials.get()` automatically; verify clicking `Sign in with Passkey` triggers the challenge + WebAuthn prompt and sends any entered 2FA code; verify password login sends the optional 2FA code when provided.
   - Test `TwoFactorField` and `PasskeyItem` rendering and state transitions.
4. **Playwright E2E tests (`playwright/login.spec.js` and new `playwright/two-factor.spec.js`)**:
   - Enroll 2FA on `/account/`, read the manual Base32 secret from the page, compute a real TOTP code, confirm enrollment, capture backup codes, log out, verify login fails without code, verify login succeeds with TOTP code, verify login succeeds with a backup code (and fails on reuse), and verify disable flow.
   - Verify `/login/` renders the optional 2FA input and the explicit `Sign in with Passkey` button without auto-prompting on load.

## Open Decisions to Confirm Before Implementing

1. **Login error message when password is correct but 2FA code is missing/wrong**:
   - Option A (more private): Return generic `401 Unauthorized` (`Invalid username, password, or 2FA code`) so an attacker with a guessed password does not learn that the password matched.
   - Option B (more helpful): Return a distinct `401` message (`Two-factor authentication code required`) when username + password match but the 2FA field was left blank.
   - Recommendation: Option A for `/api/login` (with the always-visible field already labeled `2FA or Backup Code (optional)`), and an explicit message for passkey login (where the passkey assertion already proves ownership).
2. **Locked-out self-service recovery**:
   - Option A (recommended initial scope): Admin-only 2FA reset via `/admin/` + `support@breadcrum.net`, matching existing account recovery posture.
   - Option B: Add a time-delayed (e.g., 48-hour) self-service email 2FA reset with immediate warning email and cancel link.
3. **Passkey login when user forgets to enter 2FA code first**:
   - Option A (recommended simplest): Return `401`, focus the 2FA input, user types the code and clicks `Sign in with Passkey` again.
   - Option B: Return a short-lived single-use `passkey_verified_token` so submitting the 2FA code finishes login without a second biometric prompt.
4. **TOTP + QR dependencies**:
   - Zero-dependency `node:crypto` TOTP implementation vs `otpauth` package.
   - `uqr` (tiny zero-dep ESM) vs `qrcode` for server-side SVG QR generation.
5. **Existing sessions on 2FA enable / disable / reset**:
   - Keep `api` tokens and podcast feed tokens untouched; revoke other `web`/`passkey` sessions by default on admin reset, and offer an optional checkbox (default unchecked or checked?) on self-service disable/rotate.
