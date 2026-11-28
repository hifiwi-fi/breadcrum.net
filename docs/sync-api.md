# RFC: Breadcrum Offline Sync API

- **Status:** Alpha (unstable)
- **Scope:** Delta pull endpoints (`/api/delta/*`) and opt-in idempotent write extensions on existing bookmark and archive routes
- **Implementation:** [Migration 031](../migrations/031.do.sync-change-capture.sql), [Delta schemas](../src/routes/api/delta/sync-schemas.js), [Sync integration suite](../src/routes/api/delta/sync.test.js)

## 1. Summary

This RFC defines an offline-first sync protocol for Breadcrum clients.
It adds two read endpoints (`/api/delta/bootstrap` and `/api/delta/changes`) so a client can download a library and stay up to date with small incremental pulls.
It also extends the existing bookmark and archive write endpoints with an opt-in `Idempotency-Key` header and per-field conflict checks so clients can safely retry writes across flaky connections without duplicating work or clobbering concurrent edits.

## 2. Motivation

Breadcrum's existing REST API works well for a connected web app, where every click talks directly to the server.
An offline-capable native app runs into four problems with plain REST:

1. **Missed updates from clock skew and late commits.** Polling with `updated_at > last_sync` breaks when two database transactions overlap and an earlier-timestamped transaction commits after the client already moved past its timestamp.
2. **Invisible hard deletes.** When a user deletes a bookmark, archive, episode, or podcast feed on the web, the row disappears from Postgres—leaving an offline device with no way to learn it was deleted unless it re-downloads the entire library.
3. **Unsafe retries on flaky networks.** If a mobile client sends a request and the connection drops before the response arrives, the client cannot tell whether the server applied it.
   Retrying an ordinary write can trigger a duplicate archive capture or overwrite a newer edit from another device.
4. **Unnecessary whole-record conflicts.** If a user stars a bookmark on iPhone while editing its notes on Mac, a whole-bookmark conflict check (like an ETag) forces a manual conflict even though the two edits do not touch the same field.

## 3. Goals and non-goals

### Goals

- Let a client build a complete local replica of an account's bookmarks, tags, archive summaries, and episode summaries, then stay in sync with compact delta pulls.
- Guarantee that concurrent web requests, background workers, and database cascades never cause a client to skip an update or miss a hard delete.
- Make every synced write safe to retry indefinitely after a lost response, with per-field conflict detection so independent edits merge automatically.
- Allow a device to stay offline for months and resume cleanly without losing deletes or write outcomes.
- Reuse existing API authentication (`Authorization: Bearer <token>` from `POST /api/login`) and existing write URLs so legacy clients continue working unchanged.

### Non-goals

- **Heavy content in delta payloads.** Archive HTML/text bodies and hydrated episode oEmbeds are fetched on demand through the existing authenticated resource routes.
- **Podcast feed management.** Feed records, private feed URLs, and media playback URLs stay outside sync (though feed deletions still remove orphaned episodes from surviving bookmarks).
- **Server-side sensitive filtering.** Pull responses always include the account's sensitive bookmarks; clients enforce their own "Show Sensitive" visibility locally across lists, search, and tag counts.
- **Real-time push.** Clients pull on foreground, reconnect, or manual refresh rather than holding persistent push connections.

## 4. Core design

The protocol rests on four foundational decisions.

### 1. The bookmark is the unit of replication

Instead of maintaining separate sync streams for bookmarks, tags, archives, and episodes, every sync event is scoped to a bookmark.
When a bookmark changes—or when any of its tags, archives, or episodes change—the server emits an `upsert` containing that bookmark's complete current state and complete child lists.

- **Child updates and deletes** simply replace the parent bookmark's child arrays on the client.
  If an archive, episode, or tag disappears from the next `upsert` of its parent bookmark, the client removes it locally.
- **Bookmark deletes** emit an explicit `delete` event carrying the `bookmark_id`, which tells the client to remove the bookmark and all of its local children.

### 2. Commit-ordered revisions per account

Rather than ordering changes by wall-clock timestamps, each account has a monotonically increasing integer `revision`.
Database triggers capture every change to bookmarks, tags, archives, episodes, and feeds within the writing transaction.
Right before commit, a deferred publisher locks that account's revision head, assigns the next revision numbers, and writes the change index and tombstones.

Because the lock is held until commit, a slower transaction can never become visible behind a revision a client already passed, and a rolled-back transaction publishes nothing.
Different accounts lock independently, so one busy user never blocks another.

### 3. Opt-in idempotent writes on existing routes

Rather than building a parallel sync-write API, clients send writes to the normal bookmark and archive routes with an `Idempotency-Key: <uuid>` header.
Requests without that header keep their ordinary REST behavior.
Requests with the header execute inside a single transaction that stores a compact receipt alongside the domain write, returning HTTP `200` with a `sync` receipt object.

For bookmark edits, the client sends both the new values and the starting values it edited from (`sync.base`).
The server compares each field atomically: unchanged fields apply cleanly, already-matching fields report `already_applied`, and genuinely diverging fields report `conflict` without blocking other fields in the same request.

### 4. Compact retention with a clean reset path

Hard-delete tombstones and write receipts contain only IDs, timestamps, and dispositions—never bookmark text, HTML, or tag names.
In alpha, both are retained for the lifetime of the account (and deleted when the account is deleted).
Both tables record timestamps (`deleted_at` and `created_at`) so the server can introduce a bounded retention window later—pruning old tombstones and returning `410 sync_reset_required` for expired cursors—without a schema change.
When a reset happens, staged bootstrap plus catch-up safely reconciles over the client's existing library: bookmarks deleted before the retention window disappear because they are absent from the staged baseline, bookmarks created during the scan arrive in catch-up, and pending local outbox edits stay intact.

## 5. Protocol specification

### API surface: existing vs. new

| Route | Status | What is existing | What is new (opt-in) |
| --- | --- | --- | --- |
| `POST /api/login` | Existing (unchanged) | Exchanges `user` and `password` for a Bearer token | None |
| `GET /api/delta/bootstrap` | **New** | — | Paginated initial library scan + starting changes cursor |
| `GET /api/delta/changes` | **New** | — | Cursor-based incremental `upsert` and `delete` stream |
| `PUT /api/bookmarks` | Existing (extended) | Creates/finds a bookmark (`201`/`200`, `update=true` redirect) | With `Idempotency-Key`: returns `200` + `sync` receipt (or `409` on key reuse), accepts `starred`, keeps existing bookmark untouched, rejects `update=true` |
| `PUT /api/bookmarks/:id` | Existing (extended) | Updates bookmark fields/tags or triggers `createArchive` / `createEpisode` | With `Idempotency-Key`: accepts `sync.base` + `sync.tags` for atomic per-field edits, or standalone `createArchive`, returning `200` + `sync` receipt (or `409` on key reuse) |
| `DELETE /api/bookmarks/:id` | Existing (extended) | Deletes a bookmark (`202`) | With `Idempotency-Key`: returns `200` + `sync` receipt (`deleted` / `bookmark_missing`) or `409` on key reuse |
| `DELETE /api/archives/:archive_id` | Existing (extended) | Deletes an archive (`202`/`404`) | With `Idempotency-Key`: returns `200` + `sync` receipt (`archive_deleted` / `archive_missing`) or `409` on key reuse |

On all four extended write routes, requests **without** `Idempotency-Key` keep their existing behavior, status codes, and response shapes unchanged.
Passing the new `sync` object in `PUT /api/bookmarks/:id` without `Idempotency-Key` is rejected with `400 Bad Request`.

### Authentication and headers

- Authenticate every request with `Authorization: Bearer <token>`.
- All delta and keyed write responses return `Cache-Control: private, no-store`.
- Successful delta responses advertise which keyed write operations are enabled for automatic client dispatch via the `Breadcrum-Sync-Writes` header:

```http
Breadcrum-Sync-Writes: bookmark-edit, archive-capture, archive-delete
```

Clients must check that an operation is listed in `Breadcrum-Sync-Writes` before dispatching it automatically.
Otherwise, an older deployment that ignores `Idempotency-Key` could treat the request as a normal unkeyed write.

### Bookmark wire shape

Each bookmark in a pull response carries these fields (see [sync-schemas.js](../src/routes/api/delta/sync-schemas.js) for the full JSON Schema):

| Field | Type | Description |
| --- | --- | --- |
| `id`, `url` | UUID, URL | Stable bookmark ID and normalized URL |
| `title`, `note`, `summary` | `string \| null` | Editable text fields |
| `created_at`, `updated_at` | ISO 8601 date-time | Creation time and nullable update time |
| `starred`, `toread`, `sensitive`, `done` | `boolean` | User flags plus server metadata-resolution status (`done`) |
| `archive_urls` | `string[]` | External archive links (e.g., Wayback Machine) |
| `tags` | `string[]` | Complete case-insensitive tag membership |
| `archives` | `object[]` | Complete archive summaries (`id`, `url`, `title`, `site_name`, `excerpt`, `byline`, timestamps, `extraction_method`, `ready`, `done`) |
| `episodes` | `object[]` | Complete episode summaries (`id`, `display_title`, timestamps, `medium`, `author_name`, `ready`, `done`) |

Timestamp fields (`created_at`, `updated_at`, `published_time`) are ISO 8601 strings serialized directly from Postgres `timestamptz` and are not used for sync ordering or conflict comparison.
Clients should preserve them as raw strings (or lossless parsed values) rather than round-tripping them through lossy date APIs.

### Pulling state

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Server

    Note over C,S: Phase 1 - Bootstrap (initial sign-in or 410 reset)
    C->>S: GET /api/delta/bootstrap
    S-->>C: bookmarks[], cursor (C0), next_page_token (T1)
    C->>C: Stage bookmarks and save C0

    loop While next_page_token is not null
        C->>S: GET /api/delta/bootstrap?page_token=T1
        S-->>C: bookmarks[], next_page_token (null)
        C->>C: Stage bookmarks by ID
    end

    loop Catch up until has_more is false
        C->>S: GET /api/delta/changes?cursor=C0
        S-->>C: changes[], next_cursor (C1), has_more
        C->>C: Apply changes to staged copy
    end
    C->>C: Publish staged baseline and save C1

    Note over C,S: Phase 2 - Ongoing incremental sync
    loop On foreground, reconnect, or refresh
        C->>S: GET /api/delta/changes?cursor=C1
        S-->>C: changes[] (upsert / delete), next_cursor (C2), has_more
        C->>C: Apply page and save C2 in one transaction
    end
```

Both pull routes accept `per_page` from `1` to `200` (default `20`).
Treat all cursors and page tokens as opaque, account-scoped strings; a bootstrap `page_token` and a changes `cursor` belong to different routes and are not interchangeable.

#### Phase 1: Bootstrap

Use bootstrap on initial sign-in or when recovering from a `410 sync_reset_required` reset.

1. Call `GET /api/delta/bootstrap` with no `page_token`.
   Stage the returned `bookmarks` by ID and save the `cursor` from this first response.
2. While `next_page_token` is not `null`, call `GET /api/delta/bootstrap?page_token=<next_page_token>` and stage each page.
3. Once `next_page_token` is `null`, catch up by calling `GET /api/delta/changes?cursor=<saved_cursor>` and applying changes to the staged copy until `has_more` is `false`.
4. Atomically publish the staged copy as the new local baseline and persist the final `next_cursor`.

```json
{
  "bookmarks": [
    {
      "id": "daaf1553-f414-4d85-a145-d19bd7dd1918",
      "url": "https://example.org/reading-notes",
      "title": "Reading notes",
      "note": null,
      "summary": null,
      "created_at": "2026-04-01T12:00:00.000Z",
      "updated_at": null,
      "sensitive": false,
      "starred": true,
      "toread": false,
      "done": true,
      "archive_urls": [],
      "tags": ["design"],
      "archives": [],
      "episodes": []
    }
  ],
  "cursor": "opaque-changes-cursor",
  "next_page_token": "opaque-bootstrap-token"
}
```

Bootstrap pages scan live bookmarks ordered by UUID, so writes can commit between pages.
Saving the starting `cursor` from page 1 and replaying `/changes` afterward closes that window: any edit, delete, or new bookmark that sorted behind the scan appears in catch-up.
When rebuilding an existing library, keep displaying the old library until the staged copy finishes catching up, and preserve the local outbox of pending edits.

#### Phase 2: Incremental changes

Poll `GET /api/delta/changes?cursor=<cursor>` to receive changes after your saved cursor:

```json
{
  "changes": [
    {
      "op": "upsert",
      "bookmark": {
        "id": "daaf1553-f414-4d85-a145-d19bd7dd1918",
        "url": "https://example.org/reading-notes",
        "title": "Updated reading notes",
        "note": null,
        "summary": null,
        "created_at": "2026-04-01T12:00:00.000Z",
        "updated_at": "2026-04-02T09:15:00.000Z",
        "sensitive": false,
        "starred": true,
        "toread": false,
        "done": true,
        "archive_urls": [],
        "tags": ["design", "reference"],
        "archives": [],
        "episodes": []
      }
    },
    {
      "op": "delete",
      "bookmark_id": "569c41b1-051e-457a-aa12-9a79886be6dc"
    }
  ],
  "next_cursor": "opaque-next-cursor",
  "has_more": false
}
```

Client rules for applying changes:

- Apply each page's `upsert` and `delete` operations and persist `next_cursor` in one atomic local transaction.
- Keep paging with `next_cursor` while `has_more` is `true`, and always save `next_cursor` even when `changes` is empty (a caught-up poll may return the same cursor).
- The first page of a pass fixes an upper revision bound so concurrent writes beyond that bound wait for the next pass.
  Because the server coalesces updates per live bookmark and reads its current row, apply state by bookmark ID and tolerate page replays.
- Keep at most one active pull loop per local library and ignore responses for superseded cursors.

#### Pull error handling

| Response | Meaning and required client action |
| --- | --- |
| `401` | Token is invalid or revoked. Prompt the user to re-authenticate without discarding local data or pending edits. |
| `400 invalid_sync_cursor` | Cursor is malformed, belongs to another account, or was sent to the wrong route. Fix token handling or re-bootstrap if the stored cursor is unusable. |
| `410 sync_reset_required` | The server invalidated this account's cursor generation. Stage a fresh bootstrap while preserving the local outbox. |

### Pushing state (idempotent writes)

All sync writes reuse existing bookmark and archive routes.
Adding the new `Idempotency-Key: <uuid>` header opts a single request into the sync receipt contract; omitting it leaves the route's existing REST behavior untouched.
(`Idempotency-Key` is also added to CORS `allowedHeaders`.)

Before sending any keyed write for the first time, generate a UUID and durably persist the frozen request locally (UUID, HTTP method, path, query parameters, and JSON body).
Send the request with `Idempotency-Key: <uuid>`.

- Every `Idempotency-Key` is unique across all keyed writes for an account.
- Retrying the exact same request with the same UUID returns HTTP `200` with `Cache-Control: private, no-store` and the original `sync` receipt without re-executing the write—even if the resource has since changed or been deleted.
- Reusing a UUID for a different request returns HTTP `409 Conflict` (new on these routes).
  JSON object key order does not matter when comparing intents, but array order must stay identical on retries.

#### Bookmark operations

| Operation | Route and body | Receipt `outcome` values |
| --- | --- | --- |
| **Create** | `PUT /api/bookmarks` with normal create body (`update=false`, the default) | `created`, `existing` |
| **Edit** | `PUT /api/bookmarks/:id` with new scalar values, `sync.base`, and optional `sync.tags` | `processed`, `bookmark_missing` |
| **Delete** | Bodyless `DELETE /api/bookmarks/:id` | `deleted`, `bookmark_missing` |

All bookmark receipts have the shape `{ operation_id, bookmark_id, outcome, fields, tags }`.

- **Create:** If the URL already exists in the account, the server leaves the existing bookmark untouched and returns `outcome: "existing"` with the canonical `bookmark_id`.
  If the create requests background resolution (`meta`, `episode`, or `archive`), the bookmark, job, and receipt commit together.
- **Edit:** Send new scalar values at the top level (`title`, `note`, `summary`, `starred`, `toread`, `sensitive`) and the exact starting values for those same fields under `sync.base`.
  Nullable text fields distinguish `null` from `""`, and `title` must be `null` or a non-empty string.
  Send tag changes under `sync.tags` as `{ "name": "...", "present": true | false }` (each case-insensitive tag at most once, up to 200 per request; use `sync.base: {}` for tag-only edits).

Example keyed edit request:

```http
PUT /api/bookmarks/daaf1553-f414-4d85-a145-d19bd7dd1918
Authorization: Bearer <token>
Idempotency-Key: 9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d
Content-Type: application/json

{
  "note": "My offline notes",
  "starred": true,
  "sync": {
    "base": {
      "note": "Original notes",
      "starred": false
    },
    "tags": [
      { "name": "Reference", "present": true }
    ]
  }
}
```

The server compares each edited scalar atomically against the saved row:

| Saved server value | Receipt disposition | Behavior |
| --- | --- | --- |
| Equals requested value | `already_applied` | No write needed. |
| Equals `sync.base` value | `applied` | Server updates the field. |
| Differs from both | `conflict` | Server keeps its value untouched; independent fields in the same request still apply. |

Example receipt where `note` conflicted while `starred` and the tag applied:

```json
{
  "sync": {
    "operation_id": "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d",
    "bookmark_id": "daaf1553-f414-4d85-a145-d19bd7dd1918",
    "outcome": "processed",
    "fields": {
      "note": "conflict",
      "starred": "applied"
    },
    "tags": ["applied"]
  }
}
```

Tag dispositions are returned in `tags` in request order (`applied` or `already_applied`).

#### Archive operations

| Operation | Route and body | Receipt `outcome` values |
| --- | --- | --- |
| **Capture** | `PUT /api/bookmarks/:id` with only `{"createArchive": true}` or `{"createArchive": {"url": "https://example.org/article"}}` | `archive_created`, `bookmark_missing` |
| **Delete** | Bodyless `DELETE /api/archives/:archive_id` | `archive_deleted`, `archive_missing` |

Archive receipts have the shape `{ operation_id, bookmark_id, archive_id, outcome }`.
Send archive capture separately from other keyed bookmark edits (`true` captures the bookmark's own URL).
A successful capture commits the archive row, background capture job, and receipt together; pull the parent bookmark later to observe `ready` and `done`.
On capture with a missing parent, `archive_id` is `null`; on delete with a missing archive, `bookmark_id` is `null`.
Removing a device-local offline download requires no server write.

#### Client reconciliation loop

```mermaid
sequenceDiagram
    participant C as Client Outbox
    participant S as Server API
    participant DB as Postgres

    C->>C: Persist frozen request and UUID
    C->>S: PUT /api/bookmarks/:id (Idempotency-Key: UUID, sync.base)
    S->>DB: Lock (owner_id, UUID) and check sync_mutation_receipts

    alt First attempt
        DB->>DB: Compare fields vs sync.base, apply non-conflicting fields, insert receipt
        DB-->>S: Commit transaction
    else Retry after lost response (same request hash)
        DB-->>S: Return stored receipt without re-applying
    else Key reused with different request
        DB-->>S: 409 Conflict
    end

    S-->>C: 200 OK { sync: receipt }
    C->>C: Persist receipt, remap ID or save conflicts, remove from outbox
    C->>S: GET /api/delta/changes?cursor=last_cursor
    S-->>C: Canonical bookmark upsert + next_cursor
    C->>C: Update local baseline and cursor
```

1. **Uncertain delivery (timeout or disconnect):** Keep the operation in the outbox and retry the frozen request with the same `Idempotency-Key`.
2. **Confirmed delivery (`200` receipt):** Persist the receipt locally before removing the operation from the outbox.
   Remap provisional IDs using `bookmark_id` on create, and save any `conflict` field drafts separately for user review.
3. **Refresh baseline:** Pull from the last cursor via `GET /api/delta/changes` to bring in the canonical bookmark and child summaries.
   If the pull fails, retry the pull—never re-send the already-confirmed write.

## 6. Database changes

All schema changes live in [migration 031](../migrations/031.do.sync-change-capture.sql) (with rollback in [031.undo](../migrations/031.undo.sync-change-capture.sql)).
Existing tables are not altered structurally; one index is added to `bookmarks` to support bootstrap pagination.

### New tables and constraints

| Table | Durability | Primary key / key constraints | Purpose |
| --- | --- | --- | --- |
| `sync_cursor_keys` | Logged | `PK (id)`; `secret` 32 bytes; partial unique index `sync_active_cursor_key` on `(active) WHERE active` | Stores HMAC-SHA256 signing keys for cursors and page tokens independently of login JWT keys. At most one key is active; retired keys remain so existing cursors survive rotation. Migration seeds one active key. |
| `sync_heads` | Logged | `PK (owner_id)`; `generation > 0`; `revision >= 0`; **intentionally no FK to `users`** | Tracks each account's highest published `revision` and reset `generation`. Omitting an `ON DELETE CASCADE` FK to `users` ensures account deletion removes `sync_heads` through the deferred publisher in the same late lock order as normal writes. |
| `sync_bookmark_changes` | Logged | `PK (owner_id, bookmark_id)`; `UNIQUE (owner_id, revision)`; `FK (owner_id) REFERENCES sync_heads ON DELETE CASCADE`; `revision > 0` | Compact live change index holding one row per changed live bookmark at its latest revision. Starts empty on migration because bootstrap scans `bookmarks` directly. |
| `sync_tombstones` | Logged | `PK (owner_id, resource_type, resource_id)`; `FK (owner_id) REFERENCES sync_heads ON DELETE CASCADE`; `resource_type IN ('bookmark','tag','archive','episode','feed')`; `CHECK ((bookmark_id IS NOT NULL) = (resource_type IN ('archive','episode')))`; partial index `sync_bookmark_tombstones_by_revision` on `(owner_id, revision) WHERE resource_type = 'bookmark'` | Account-lifetime hard-delete log storing identifiers and revisions only. Bookmark tombstones are emitted as wire `delete` events; child tombstones record cascade history. |
| `sync_mutation_receipts` | Logged | `PK (owner_id, operation_id)`; `FK (owner_id) REFERENCES users ON DELETE CASCADE`; `request_hash` 32 bytes (SHA-256); `receipt` JSON object; `created_at` | Idempotency receipts committed alongside keyed writes. `request_hash` detects `409` reuse of an `Idempotency-Key` with a different intent; `receipt` stores IDs and dispositions without bookmark text or tag names; `created_at` supports future retention pruning. |
| `sync_pending_changes` | **Unlogged** | `PK (transaction_id, owner_id, resource_type, resource_id, is_delete)` | Transaction-local buffer written by capture triggers without taking account head locks. Deduplicates repeated touches to the same resource within one transaction (`ON CONFLICT DO NOTHING`) and is drained before commit. |
| `sync_pending_transactions` | **Unlogged** | `PK (transaction_id)` | Holds at most one row per writing transaction (`ON CONFLICT DO NOTHING`) so the deferred publication trigger fires exactly once per transaction at commit. |

**New index on existing table:** `sync_bookmarks_by_owner_and_id` on `bookmarks (owner_id, id)` supports keyset pagination by immutable bookmark UUID during `/api/delta/bootstrap`.

### Triggers

Migration 031 installs eight immediate `AFTER` row-level capture triggers and one deferred constraint trigger:

| Trigger | Table & timing | Function | What it does |
| --- | --- | --- | --- |
| `sync_capture_bookmarks` | `bookmarks`, `AFTER INSERT OR UPDATE OR DELETE` | `sync_capture_resource('bookmark')` | Buffers a bookmark upsert (on insert/update) or bookmark tombstone (on delete). |
| `sync_capture_archives` | `archives`, `AFTER INSERT OR UPDATE OR DELETE` | `sync_capture_resource('archive')` | Buffers a parent bookmark upsert (and old parent if `owner_id`/`bookmark_id` changes on update). On delete, also buffers an `archive` tombstone with `bookmark_id`. |
| `sync_capture_episodes` | `episodes`, `AFTER INSERT OR UPDATE OR DELETE` | `sync_capture_resource('episode')` | Buffers a parent bookmark upsert (and old parent if reassigned). On delete, also buffers an `episode` tombstone with `bookmark_id`. |
| `sync_capture_bookmarks_tags` | `bookmarks_tags`, `AFTER INSERT OR UPDATE OR DELETE` | `sync_capture_membership()` | Looks up the surviving parent bookmark in `bookmarks` and buffers a bookmark upsert. |
| `sync_capture_tag_deletes` | `tags`, `AFTER DELETE` | `sync_capture_resource('tag')` | Buffers a `tag` tombstone (covers explicit deletes, cascades, and `prune_tags`). |
| `sync_capture_tag_renames` | `tags`, `AFTER UPDATE OF name` (`WHEN old.name::text IS DISTINCT FROM new.name::text`) | `sync_capture_tag_rename()` | Buffers a non-delete `tag` marker so the deferred publisher expands it to attached bookmarks after locking `sync_heads`. Catches spelling and case-only changes while ignoring no-op pins. |
| `sync_capture_feed_deletes` | `podcast_feeds`, `AFTER DELETE` | `sync_capture_resource('feed')` | Buffers a `feed` tombstone; cascaded episode deletes are handled by `sync_capture_episodes`. |
| `sync_capture_account_deletes` | `users`, `AFTER DELETE` | `sync_capture_account_delete()` | Buffers an internal `account` deletion marker so `sync_heads` is removed at commit. |
| `sync_publish_at_commit` | `sync_pending_transactions`, `AFTER INSERT DEFERRABLE INITIALLY DEFERRED` | `sync_publish_changes()` | Runs once at commit: loops over affected accounts in `owner_id` order, locks `sync_heads` (`FOR NO KEY UPDATE`), expands tag renames, assigns strictly increasing revisions to live upserts and tombstones, removes deleted bookmarks from `sync_bookmark_changes`, updates `sync_heads.revision`, and drains both unlogged buffers. |

### How operations, triggers, and locks interact

```mermaid
flowchart TD
    W[Domain writes: web routes, workers, keyed sync, FK cascades]
    W --> T1[Immediate AFTER triggers on bookmarks, archives, episodes, bookmarks_tags, tags, podcast_feeds, users]
    T1 --> B1[sync_pending_changes - unlogged tx buffer]
    T1 --> B2[sync_pending_transactions - 1 row per tx]
    B2 -->|At COMMIT| P[Deferred trigger: sync_publish_at_commit]
    P --> L[Lock sync_heads in ascending owner_id order]
    L --> D{Account deleted?}
    D -->|Yes| AD[Delete sync_heads row - cascades changes and tombstones]
    D -->|No| R[Expand tag renames and assign increasing revisions]
    R --> U[Upsert sync_bookmark_changes for live bookmarks]
    R --> TB[Insert sync_tombstones and remove deleted bookmark from sync_bookmark_changes]
    U --> H[Update sync_heads.revision and drain unlogged buffers]
    TB --> H
    AD --> DR[Drain unlogged buffers]
```

- **Bookmark create or edit (web, worker, or keyed sync):** Domain writes fire `sync_capture_bookmarks`, which inserts into `sync_pending_changes` and `sync_pending_transactions` without taking any account lock.
  At commit, `sync_publish_at_commit` locks `sync_heads` for that account, bumps `revision`, upserts `sync_bookmark_changes`, and drains the buffers.
- **Tag-only edit and `prune_tags`:** Adding or removing rows in `bookmarks_tags` fires `sync_capture_bookmarks_tags`, refreshing the parent bookmark even though the `bookmarks` row itself was not updated.
  If removing a membership orphans a tag, the existing `prune_tags` trigger deletes it from `tags`, which fires `sync_capture_tag_deletes` to record a `tag` tombstone.
  In keyed edits, adding an existing tag uses `ON CONFLICT (name, owner_id) DO UPDATE SET name = tags.name` to pin the tag row against a concurrent `prune_tags`; because `old.name::text` and `new.name::text` are identical, `sync_capture_tag_renames` does not fire.
- **Tag rename:** `sync_capture_tag_renames` buffers a non-delete `tag` marker instead of scanning `bookmarks_tags` immediately.
  At commit, `sync_publish_changes()` expands that marker into bookmark upserts *after* locking `sync_heads`, guaranteeing it sees any membership that published first (while any membership publishing later emits its own upsert).
- **Bookmark hard delete with cascades:** Deleting a bookmark fires `sync_capture_bookmarks` (bookmark delete) and cascades through foreign keys to `bookmarks_tags`, `archives`, and `episodes`.
  `sync_capture_bookmarks_tags` finds no surviving row in `bookmarks` and queues nothing; `sync_capture_archives` and `sync_capture_episodes` queue child tombstones plus parent bookmark upserts.
  At commit, `sync_publish_changes()` filters out the parent bookmark upsert via `EXISTS (SELECT FROM bookmarks ...)` and deletes any entry in `sync_bookmark_changes`, so only the tombstones are written and clients receive a single bookmark `delete` event on the wire.
- **Podcast feed delete:** Deleting a feed fires `sync_capture_feed_deletes` (`feed` tombstone) and cascades to `DELETE FROM episodes`, firing `sync_capture_episodes` (`episode` tombstones + parent bookmark upserts).
  Because the parent bookmarks survive, `sync_publish_changes()` updates them in `sync_bookmark_changes` so clients drop the removed episodes on the next pull.
- **Account delete:** Deleting a user cascades to bookmarks, tags, archives, episodes, feeds, and `sync_mutation_receipts`, and fires `sync_capture_account_deletes`.
  At commit, `sync_publish_changes()` detects the `account` marker and runs `DELETE FROM sync_heads WHERE owner_id = ...` (which cascades to `sync_bookmark_changes` and `sync_tombstones`) without publishing redundant tombstones.
- **Keyed writes and lock ordering:** Keyed mutations acquire locks in a strict order: `FOR KEY SHARE` on `users` → `pg_advisory_xact_lock(owner_id, operation_id)` → domain row locks (`FOR NO KEY UPDATE` or `FOR KEY SHARE` on `bookmarks`) → domain writes + `sync_mutation_receipts` insert → deferred `sync_publish_at_commit` locking `sync_heads` in ascending `owner_id` order.
  Because `sync_heads` is always locked last and in sorted account order, concurrent web writes, bulk worker updates, keyed sync writes, and account deletions cannot deadlock on sync state.
- **Rollbacks, savepoints, and read snapshots:** Rolling back a transaction or `SAVEPOINT` automatically discards its buffered rows in `sync_pending_changes` and `sync_pending_transactions`, so aborted writes publish nothing.
  Pull endpoints (`/bootstrap` and `/changes`) run inside `REPEATABLE READ READ ONLY` transactions so `sync_heads`, `sync_bookmark_changes`, `sync_tombstones`, and `bookmarks` are always read from one consistent MVCC snapshot.

## 7. Failure modes and edge cases

| Scenario | How the protocol handles it |
| --- | --- |
| **Connection drops after server commits a write** | Client retries the exact frozen request with the same `Idempotency-Key`. Server returns the original receipt without re-applying the write or queueing a second background job. |
| **Offline edit to a bookmark deleted on the web** | Server returns `outcome: "bookmark_missing"`. The bookmark stays deleted on the server, and the client surfaces the unsent draft so the user can copy it or explicitly create a new bookmark. |
| **Offline create for a URL that already exists** | Server leaves the existing bookmark intact and returns `outcome: "existing"` with its canonical `bookmark_id`. Client remaps any provisional references and reconciles explicit offline edits against the pulled bookmark. |
| **Two devices edit the same field offline** | Second device receives `conflict` for that field while unrelated fields in the same request apply. Client shows the latest server value alongside the saved draft and submits any resolution as a new operation with a new `Idempotency-Key`. |
| **Device stays offline for months** | Tombstones, receipts, and retired cursor signing keys are retained for the lifetime of the account, so the device resumes from its last cursor without forced resets. |
| **User deletes a podcast feed on the web** | Feed deletion records a feed tombstone and cascades to episode tombstones, marking surviving parent bookmarks dirty so the removed episodes disappear on the next pull. |

## 8. Alternatives considered

- **Timestamp cursor with ID tie-breaker:** Simpler schema using `updated_at`, but cannot prevent skipping late-committing transactions and still needs separate tracking for hard deletes and child tables.
- **Append-only change log:** Preserves every intermediate state for audit or replay, but uses more storage and forces offline clients to download redundant history when they only need current state.
- **PostgreSQL logical decoding:** Reduces database triggers, but adds replication-slot monitoring, durable consumer offsets, and translation from raw row WAL events into account-scoped bookmark projections.
- **Separate sync streams per resource (or separate starred/unread ID sets):** Shrinks payloads when child collections are large, but forces clients to coordinate multiple cursors, bootstrap ordering, joins, cascades, and stable tag IDs.
- **Dedicated `/api/sync/mutate` endpoint:** Centralizes batching, but creates a second write surface that must stay aligned with existing validation, auth, and side effects.
- **Last-write-wins or whole-bookmark ETags:** Simpler conflict logic, but either silently overwrites offline edits (LWW) or blocks unrelated edits like starring a bookmark while a note changed (ETag).
- **Time-limited tombstone and receipt retention:** Caps storage growth, but forces re-bootstraps for long-offline devices and requires an "outcome unknown" recovery path so expired receipts cannot silently re-execute.

## 9. Rollout and current status

- **Pull endpoints** (`/api/delta/bootstrap` and `/api/delta/changes`) are implemented and cover bookmarks, tags, archive summaries, and episode summaries.
- **Advertised writes:** `Breadcrum-Sync-Writes` currently advertises `bookmark-edit, archive-capture, archive-delete`.
- **Unadvertised writes:** Keyed `PUT /api/bookmarks` (create) and `DELETE /api/bookmarks/:id` (delete) are implemented on the server and tested in [sync.test.js](../src/routes/api/delta/sync.test.js), and will be added to `Breadcrum-Sync-Writes` once ready for automatic client dispatch.
- **Planned retention window:** Tombstones (`deleted_at`) and receipts (`created_at`) currently have no automatic expiry in alpha, but a bounded retention window (pruning old tombstones and returning `410 sync_reset_required` for older cursors) is planned before general availability.
