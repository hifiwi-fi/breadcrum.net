# Multi-Tenant Isolation & Shared Resources Plan

Tracking issue: [hifiwi-fi/breadcrum.net#960](https://github.com/hifiwi-fi/breadcrum.net/issues/960)

## Phase 1 PR Stack

1. [JWT token ownership (#965)](https://github.com/hifiwi-fi/breadcrum.net/pull/965) scopes token verification and last-seen updates to the owning user.
   A focused test in `src/plugins/api/jwt.test.js` verifies that a token stops authenticating when its database row no longer belongs to that user.
2. [Schema integrity (#966)](https://github.com/hifiwi-fi/breadcrum.net/pull/966) enforces same-tenant links with composite foreign keys and limits pruning to the deleted link's tag in a single transactional migration (`033`).
   Application writers pass `owner_id` explicitly when inserting or deleting `bookmarks_tags` rows.
   A direct database test in `src/resources/tenant-integrity.test.js` verifies cross-tenant foreign-key rejections and scoped tag pruning.
3. [Pagination indexes (#967)](https://github.com/hifiwi-fi/breadcrum.net/pull/967) adds `(owner_id, created_at desc)` indexes for bookmarks, archives, and episodes in a single migration (`034`).
   These avoid scanning and sorting a tenant's entire library on paginated list queries without changing sort tie-breaks or cursor semantics.
4. [Full-text search indexes (#968)](https://github.com/hifiwi-fi/breadcrum.net/pull/968) uses the separately provisioned `btree_gin` extension to replace `bookmarks_tsv_idx`, `archives_tsv_idx`, and `episodes_tsv_idx` with `USING gin (owner_id, tsv)` in a single migration (`035`).
   Rollback restores the original `gin (tsv)` indexes and leaves `btree_gin` installed because its lifecycle is managed separately.
   These indexes improve potential access paths; they do not enforce tenant isolation.

This stack covers Phase 1 only and has not been deployed.
Track database role separation, row-level security, and sharing as follow-up work in [#960](https://github.com/hifiwi-fi/breadcrum.net/issues/960).

## Baseline

Before Phase 1, Breadcrum enforces multi-tenant isolation strictly at the application layer across a shared PostgreSQL 17 schema and a single `DATABASE_URL` connection pool.
Existing API routes, queries, and workers are disciplined about passing `owner_id`, but PostgreSQL itself provides no structural enforcement against cross-tenant reads, cross-tenant writes, or cross-tenant foreign-key references.

This plan outlines a phased adoption of native PostgreSQL isolation features—composite tenant foreign keys, least-privilege roles, Row-Level Security (RLS), and tenant-scoped indexes—while remaining compatible with PgBouncer transaction pooling, `pipeline: true`, `pg-boss`, Fly release migrations, and eventual user-to-user resource sharing.

## Pre-Phase-1 Isolation Assessment

### Strengths

- Tenant-owned tables (`bookmarks`, `tags`, `podcast_feeds`, `episodes`, `archives`, `auth_tokens`) all carry a `NOT NULL` `owner_id` foreign key to `users(id)` with `ON DELETE CASCADE`, and `passkeys` carries `user_id` with `ON DELETE CASCADE`.
- Authenticated identity is derived from verified JWT credentials (`src/plugins/api/jwt.js`) or validated podcast feed tokens (`src/routes/api/feeds/_feed/autohooks.js`), rather than untrusted request parameters.
- SQL queries use parameterized `@nearform/sql` templates and consistently include `owner_id` predicates across primary queries and CTEs (for example in `src/routes/api/bookmarks/get-bookmarks-query.js` and `src/routes/api/search/bookmarks/get-search-bookmarks-query.js`).
- Redis `urlCache` keys in `src/plugins/shared/cache.js` include `userId`.

### Gaps and Structural Risks

- **Single privileged role and no RLS:** `src/plugins/shared/pg.js` and `src/plugins/shared/pgboss.js` share one `DATABASE_URL` across API routes, admin endpoints, and background workers, with no RLS policies or role separation in `migrations/`.
A single omitted `AND owner_id = $1` in any new route, CTE, or worker query causes immediate cross-tenant access (IDOR).
- **Cross-tenant foreign keys are permitted by the schema:** `bookmarks_tags` (`migrations/001.do.sql`) has no `owner_id` column and references `bookmarks(id)` and `tags(id)` independently, allowing a bookmark from one user to be linked to a tag owned by another.
Similarly, `archives` (`migrations/013.do.readability-archive.sql`) and `episodes` (`migrations/003.do.add-podcast-anything.sql`) use separate single-column foreign keys for `owner_id`, `bookmark_id`, and `podcast_feed_id`, and `users.default_podcast_feed_id` does not enforce ownership.
Helper functions such as `createArchive` (`src/resources/archives/archive-query-create.js`), `createEpisode` (`src/resources/episodes/episode-query-create.js`), and `putTagsQuery` (`src/resources/tags/put-tags-query.js`) rely on callers having verified `bookmarkId` ownership beforehand.
- **Unscoped trigger:** `prune_tags()` (`migrations/002.do.update-prune-tag.sql`) deletes orphaned tags across all tenants on every `DELETE` from `bookmarks_tags` rather than scoping to the deleted tag or owner.
- **Global full-text search indexes:** `migrations/018.do.fts.sql` defines `GIN (tsv)` indexes on `bookmarks`, `archives`, and `episodes` without `owner_id`, scanning global posting lists across all tenants before filtering by owner.
- **Minor auth lookup gap:** The JWT `trusted` callback in `src/plugins/api/jwt.js` queries `auth_tokens` by `jti` without also checking `owner_id = decodedToken.id`.

## Target Architecture

### Transaction-Scoped Tenant Context (PgBouncer-Safe)

Because `src/plugins/shared/pg.js` connects through PgBouncer and enables `pipeline: true`, session-level `SET` must never be used because it leaks state across pooled connections.
Instead, tenant-scoped queries run inside a transaction through a shared helper that sets a transaction-local GUC variable:

```js
/**
 * Execute a callback inside a transaction with PostgreSQL RLS tenant context set.
 *
 * @template T
 * @param {import('#resources/types/pg-client.js').PgClient} pg
 * @param {string} userId
 * @param {(client: import('pg').PoolClient) => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function withTenant (pg, userId, fn) {
  return pg.transact(async client => {
    await client.query(
      "select set_config('app.current_user_id', $1, true)",
      [userId]
    )
    return fn(client)
  })
}
```

Passing `true` as the third argument to `set_config` makes the setting equivalent to `SET LOCAL`.
PgBouncer keeps the backend connection pinned to the transaction, and PostgreSQL clears `app.current_user_id` automatically on `COMMIT` or `ROLLBACK`.
If any code forgets to call `withTenant`, `current_setting('app.current_user_id', true)` evaluates to `NULL` or `''`, and fail-closed policies return zero rows and reject writes.

### Role Separation

- **`breadcrum_migrator`:** Owns tables and runs migrations (`pnpm run migrate` / Fly `release_command`).
- **`breadcrum_app`:** Configured with `NOSUPERUSER NOBYPASSRLS` and used by API traffic.
Because it is not the table owner, RLS applies automatically without requiring `FORCE ROW LEVEL SECURITY` to interfere with migrations.
- **`breadcrum_worker` / `breadcrum_admin`:** Per-user background jobs (such as `src/workers/bookmarks/index.js`) already receive `job.data.userId` and should run through `withTenant`.
Only cross-tenant maintenance jobs (`cleanup-stale-tokens`, `cleanup-stale-resolutions`) and `/api/admin/*` routes use a separate privileged role/pool with `BYPASSRLS`.

### Pre-Authentication Lookups

Endpoints that run before a tenant identity is established—password login, passkey authentication, JWT `auth_tokens` verification (`src/plugins/api/jwt.js`), and podcast feed Basic Auth (`src/routes/api/feeds/_feed/autohooks.js`)—should call narrow `SECURITY DEFINER` functions with `SET search_path = pg_catalog, public`.
Each function returns only the minimum columns required to verify credentials, keeping `breadcrum_app` unable to `SELECT` arbitrary rows from `users`, `auth_tokens`, `passkeys`, or `podcast_feeds`.

## Phased Rollout Plan

### Phase 1: Schema-Enforced Tenant Integrity and Index Isolation

This phase works under the existing single-role pool, but enforcing the new keys requires a validated backfill and a rollout lock budget.
Coordinate migration numbering with other pending migrations before merging and rehearse the backfill on representative data before release.

1. Add `UNIQUE (owner_id, id)` constraints on `bookmarks`, `tags`, and `podcast_feeds`.
2. Add `owner_id` to `bookmarks_tags`, backfill it from `bookmarks.owner_id`, and set it `NOT NULL`.
3. Replace single-column foreign keys with composite `(owner_id, <fk_id>)` foreign keys on:
   - `bookmarks_tags (owner_id, bookmark_id)` referencing `bookmarks (owner_id, id) on delete cascade`.
   - `bookmarks_tags (owner_id, tag_id)` referencing `tags (owner_id, id) on delete cascade`.
   - `archives (owner_id, bookmark_id)` referencing `bookmarks (owner_id, id) on delete cascade`.
   - `episodes (owner_id, bookmark_id)` referencing `bookmarks (owner_id, id) on delete cascade`.
   - `episodes (owner_id, podcast_feed_id)` referencing `podcast_feeds (owner_id, id) on delete cascade`.
   - `users (id, default_podcast_feed_id)` referencing `podcast_feeds (owner_id, id)`.
4. Update `prune_tags()` to scope deletion to `OLD.tag_id` and `OLD.owner_id` instead of scanning all tenants.
5. Use the separately provisioned `btree_gin` extension to replace `bookmarks_tsv_idx`, `archives_tsv_idx`, and `episodes_tsv_idx` with `USING gin (owner_id, tsv)`.
6. Add tenant-leading `(owner_id, created_at desc)` pagination indexes on `bookmarks`, `archives`, and `episodes`.
7. Scope the `auth_tokens` lookup and last-seen update in `src/plugins/api/jwt.js` to both the token ID and its owner.

### Phase 2: Role Separation and Resource Guardrails

1. Provision `breadcrum_migrator`, `breadcrum_app` (`NOSUPERUSER NOBYPASSRLS`), and privileged admin/maintenance role(s) in local dev, CI, and production environments.
2. Grant `breadcrum_app` only the minimum table, sequence, and function privileges required by API traffic, revoking unnecessary access to internal/admin tables (`sns`, `email_blackhole`, `pgboss` maintenance tables).
3. Configure role-level timeouts on `breadcrum_app` to limit noisy-neighbor impact without constraining migrations or long-running workers:

```sql
alter role breadcrum_app set statement_timeout = '10s';
alter role breadcrum_app set lock_timeout = '2s';
alter role breadcrum_app set idle_in_transaction_session_timeout = '15s';
```

### Phase 3: Row-Level Security (RLS)

1. Introduce `withTenant(pg, userId, fn)` and narrow `SECURITY DEFINER` pre-auth lookup functions.
2. Enable fail-closed RLS policies on `bookmarks`, `tags`, `bookmarks_tags`, `archives`, `episodes`, `podcast_feeds`, `auth_tokens`, and `passkeys`:

```sql
alter table bookmarks enable row level security;

create policy bookmarks_owner_all on bookmarks
  for all
  using (owner_id = nullif(current_setting('app.current_user_id', true), '')::uuid)
  with check (owner_id = nullif(current_setting('app.current_user_id', true), '')::uuid);
```

3. Migrate tenant-scoped API routes and per-user worker jobs to run through `withTenant`.
4. Retain explicit `WHERE owner_id = $1` predicates on owned-only queries as defense-in-depth and to assist the query planner.

### Phase 4: Eventual Support for Shared Resources

Every resource retains a single canonical `owner_id`, and sharing is modeled as an explicit access grant layered on top of ownership rather than co-ownership.
This preserves Phase 1's composite foreign keys and cascades cleanly when a resource or owning account is deleted.

#### Share Grant Tables

Create per-resource share tables (such as `bookmark_shares` and `archive_shares`) so composite foreign keys enforce that only the actual owner can share a resource:

```sql
create type share_permission as enum ('read');

create table bookmark_shares (
  id uuid primary key default gen_random_uuid(),
  owner_id uuid not null,
  bookmark_id uuid not null,
  shared_with_user_id uuid not null,
  permission share_permission not null default 'read',
  include_archives boolean not null default false,
  created_at timestamptz not null default now(),
  expires_at timestamptz,

  constraint chk_no_self_share
    check (owner_id <> shared_with_user_id),

  constraint uq_bookmark_share_recipient
    unique (bookmark_id, shared_with_user_id),

  constraint fk_bookmark_owner
    foreign key (owner_id, bookmark_id)
      references bookmarks (owner_id, id)
      on delete cascade,

  constraint fk_shared_with_user
    foreign key (shared_with_user_id)
      references users (id)
      on delete cascade
);

create index idx_bookmark_shares_recipient
  on bookmark_shares (shared_with_user_id, bookmark_id);
```

#### Additive `PERMISSIVE` RLS Policies

PostgreSQL combines multiple `PERMISSIVE` policies for the same command with `OR`.
Phase 3's `bookmarks_owner_all` policy stays unchanged, and sharing adds a read-only policy:

```sql
create policy bookmarks_shared_read on bookmarks
  for select
  using (
    exists (
      select 1
      from bookmark_shares s
      where s.bookmark_id = bookmarks.id
        and s.shared_with_user_id = nullif(current_setting('app.current_user_id', true), '')::uuid
        and (s.expires_at is null or s.expires_at > now())
    )
  );
```

Enable RLS on `bookmark_shares` (and `archive_shares`) as well so owners can `ALL` (create, inspect, and revoke shares they own) while recipients can `SELECT` (and optionally `DELETE` to leave) shares granted to them.
Because `bookmarks_shared_read` applies only to `FOR SELECT`, recipients cannot `UPDATE` or `DELETE` shared bookmarks.

#### Transitive Exposure and Private Fields

- **Related tables (`archives`, `episodes`, `tags`):** Each child table keeps its own RLS policy, so sharing a bookmark does not expose its archives, episodes, or tags unless an explicit `FOR SELECT` policy allows it (for example, checking `archive_shares` or `bookmark_shares.include_archives = true`).
- **Private columns (`note`, `sensitive`):** Because RLS is row-level rather than column-level, shared-read queries must explicitly mask private columns (for example `case when bm.owner_id = $viewerId then bm.note else null end as note`) or read from a restricted view.
- **Owned vs. shared endpoints:** Personal library list and search endpoints (`GET /api/bookmarks`, `GET /api/search/bookmarks`) retain `WHERE bm.owner_id = $1` so shared items do not bleed into a user's own feed.
Single-resource reads (`GET /api/bookmarks/:id`, `GET /api/archives/:id`) and dedicated "shared with me" views omit the `owner_id = $1` filter, rely on RLS (`owner OR valid share`), and return `bm.owner_id = $viewerId as is_owner` so clients render read-only controls appropriately.
- **Unauthenticated / link-based shares (optional later):** Keep table-level RLS strict for `breadcrum_app` and resolve public share tokens through a narrow `SECURITY DEFINER` function (mirroring podcast feed tokens) that returns only explicitly shareable columns.

## Verification and Testing Plan

- **Phase 1 tests:** Verify that inserting a `bookmarks_tags`, `archives`, or `episodes` row referencing another user's `bookmark_id` or `tag_id` fails with a foreign-key violation, and that deleting a bookmark's tags does not affect orphaned tags belonging to another user.
- **Phase 2–3 tests:** Run integration tests connected as `breadcrum_app` verifying that:
  - Queries without `app.current_user_id` set return zero rows and reject writes.
  - Queries scoped to User A cannot read, update, or delete User B's bookmarks, tags, archives, episodes, feeds, tokens, or passkeys even when `WHERE owner_id = ...` is omitted.
  - Pooled sequential and concurrent requests across different tenants do not leak `app.current_user_id` between transactions.
  - Pre-auth flows (login, passkey verification, JWT validation, podcast feed Basic Auth) work without broad `SELECT` privileges on auth tables.
- **Phase 4 tests:** Verify that Alice can share only her own bookmarks/archives, Bob can read a shared bookmark (with private notes masked) but cannot update or delete it, Bob's personal list endpoint excludes Alice's shared bookmark, and revoking or expiring the share immediately removes Bob's access.

## Notes and Non-Goals

- **Declarative partitioning (`PARTITION BY HASH (owner_id)`)** is deferred until table sizes justify the operational overhead.
Phase 1's composite `(owner_id, id)` unique constraints keep partitioning straightforward to adopt later.
- **Shared public metadata caches:** `ytdlpCache` in `src/plugins/shared/cache.js` is intentionally shared by URL across tenants for public media metadata and is outside database RLS, though it should be revisited if private authenticated media URLs are ever supported.
