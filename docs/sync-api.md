# Breadcrum sync API

> **Status:** Alpha (unstable).
> The delta endpoints and opt-in write extensions described here may change without notice.

This document explains how offline-capable clients sync a Breadcrum library with the server.
Sync builds on the existing API authentication and bookmark, archive, and episode routes rather than replacing them.

## How sync works

Sync has two halves:

1. **Pulling changes (read):** First, download a full snapshot of the library using `/api/delta/bootstrap`.
   After that, poll `/api/delta/changes` with an opaque cursor to receive only bookmarks that were added, updated, or deleted since your last sync.
2. **Pushing changes (write):** Send writes to the normal bookmark and archive endpoints, adding an `Idempotency-Key` header with a client-generated UUID.
   The server records a compact receipt alongside the write so you can safely retry after a dropped connection without duplicating work, and it compares edited fields individually so concurrent edits to different fields don't block each other.

### Authentication

Authenticate as the account owner with `Authorization: Bearer <token>`.
Use the existing `POST /api/login` endpoint (with `user` and `password`) to obtain a token.
Every delta and keyed write response sets `Cache-Control: private, no-store`.

## What gets synced

The **bookmark** is the single unit of replication.
When a bookmark changes—or when any of its tags, archives, or episodes change—the server sends the full bookmark record with its complete current lists of tags, archive summaries, and episode summaries.

When you receive an `upsert` for a bookmark, replace your local server copy of that bookmark and all three child collections wholesale.
If a tag, archive, or episode was deleted on the server, it simply disappears from the next `upsert` of its parent bookmark.
If the bookmark itself was deleted, the server sends an explicit `delete` operation, and you should remove the bookmark and all of its local children.

### Bookmark payload

Each bookmark in a bootstrap or changes response has these fields (see [sync-schemas.js](../src/routes/api/delta/sync-schemas.js) for the full JSON Schema):

| Field | Type | Notes |
| --- | --- | --- |
| `id`, `url` | UUID, URL | Stable bookmark identifier and normalized URL |
| `title`, `note`, `summary` | `string \| null` | User-editable text fields |
| `created_at`, `updated_at` | ISO 8601 date-time | `updated_at` is nullable |
| `starred`, `toread`, `sensitive`, `done` | `boolean` | Flags and server metadata-resolution status (`done`) |
| `archive_urls` | `string[]` | External archive links (e.g., Wayback Machine) |
| `tags` | `string[]` | Complete tag membership (case-insensitive names) |
| `archives` | `object[]` | Complete list of archive summaries (ID, URL, title, site name, excerpt, byline, timestamps, extraction method, `ready`, `done`) |
| `episodes` | `object[]` | Complete list of episode summaries (ID, display title, timestamps, medium, author name, `ready`, `done`) |

### What stays out of sync payloads

- **Heavy content:** Archive HTML/text bodies and hydrated episode oEmbeds are not included in delta pages.
  Fetch them on demand through the existing authenticated archive and episode endpoints.
- **Podcast feeds and media:** Feed records, private feed URLs, and media playback URLs are excluded.
  However, if a user deletes a feed on the server and that cascades to delete episodes, the surviving parent bookmarks are marked dirty so the removed episodes disappear on the next pull.
- **Sensitive visibility:** Pull responses always include the account's sensitive bookmarks.
  Clients are responsible for applying their own "Show Sensitive" toggle to lists, search results, and tag counts.

## Pulling a library

Both pull routes accept `per_page` from `1` to `200` (default `20`).
Treat all cursors and page tokens as opaque, account-scoped strings.
Note that a bootstrap `page_token` and a changes `cursor` are different token types and cannot be swapped between routes.

### Step 1: Bootstrap (initial download)

Use bootstrap to build a fresh local baseline when a user first signs in, or when the server asks you to reset.

1. Call `GET /api/delta/bootstrap` with no `page_token`.
   Stage the returned `bookmarks` by ID and save the `cursor` from this first response.
2. While `next_page_token` is not `null`, call `GET /api/delta/bootstrap?page_token=<next_page_token>` and stage each page of bookmarks.
3. Once `next_page_token` is `null`, catch up by calling `GET /api/delta/changes?cursor=<saved_cursor>` and applying those changes to your staged copy until `has_more` is `false`.
4. Swap the completed staged copy in as your new local baseline and save the final `next_cursor`.

Example bootstrap response:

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

**Why the catch-up step matters:** Bootstrap scans live bookmarks ordered by UUID, and writes can happen while you are paging through them.
Because the first response captures a starting `cursor`, the catch-up pass automatically picks up any edits, deletes, or newly inserted bookmarks that sorted behind your scan position.
When rebuilding an existing local library, keep showing the old library until the staged copy finishes catching up, and never discard your local outbox of pending edits.

### Step 2: Incremental changes

Once bootstrapped, poll `GET /api/delta/changes?cursor=<cursor>` whenever you want to sync.

Example changes response:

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

For each page:

- Apply every `upsert` (replace the local server copy by bookmark ID) and `delete` (remove the bookmark and its local descendants).
- Persist the page's changes and `next_cursor` together in one local transaction.
- Keep paging with `next_cursor` while `has_more` is `true`, and save the final `next_cursor` for your next poll—even if `changes` was empty.
  When you are already caught up, the server may return the same cursor again.

**Good to know when building a client:**

- **Bounded windows:** The first page of a changes pass fixes an upper revision bound.
  Any edits committed after that bound are held for the next pass, so a busy account won't keep you paging forever.
- **Coalesced state:** The server only keeps the latest revision per live bookmark and reads its current row.
  If a bookmark is edited again mid-pass and moves past the window bound, you will receive its newer state in the following pass.
  Apply changes by ID and make sure your client tolerates replaying the same page.
- **One pull at a time:** Run at most one active pull loop per local library and ignore responses for superseded cursors.

### Handling pull errors

| Status & code | What it means and what to do |
| --- | --- |
| `401` | The Bearer token is missing, invalid, or revoked. Prompt the user to re-authenticate while keeping local data and pending edits intact. |
| `400 invalid_sync_cursor` | The token is malformed, belongs to a different account, or was sent to the wrong endpoint (e.g., a bootstrap token sent to `/changes`). Check your token handling, or start a fresh bootstrap if the stored cursor is unusable. |
| `410 sync_reset_required` | The server invalidated this account's cursor generation. Stage a new bootstrap from scratch while preserving your local outbox. |

## Writing changes safely (idempotent writes)

Mobile and desktop clients often lose connectivity mid-request.
Without idempotency, retrying a timed-out request could create duplicate archives or overwrite a newer edit from another device.

Breadcrum solves this by letting clients opt in to **retry-safe writes** on the existing resource endpoints using an `Idempotency-Key` header.

### Checking server capabilities

Every successful delta response includes a `Breadcrum-Sync-Writes` header listing the write operations that the server currently advertises for automatic dispatch:

```http
Breadcrum-Sync-Writes: bookmark-edit, archive-capture, archive-delete
```

Clients should check that an operation is listed in this header before dispatching it automatically.
Otherwise, an older deployment without the sync extension could treat the request as a normal unkeyed write.
(The server also accepts `Idempotency-Key` for bookmark create and bookmark delete, though they are currently unadvertised.)

### How `Idempotency-Key` works

1. Before sending a write for the first time, generate a UUID and persist the full frozen request locally (UUID, HTTP method, path, query parameters, and JSON body).
2. Send the request with `Idempotency-Key: <uuid>`.
   Requests without this header keep their normal non-sync behavior.
3. On success, the server returns `200 OK` with a JSON body containing a `sync` receipt object.
4. If the network drops and you aren't sure whether the write succeeded, retry the **exact same request** with the **exact same UUID**.
   The server returns the original receipt without executing the write a second time—even if the bookmark or archive was later modified or deleted.

Keep these rules in mind:

- Each `Idempotency-Key` is unique across all keyed writes for an account.
- Reusing a UUID for a different request returns `409 Conflict`.
- JSON object key order does not matter when the server checks for key reuse, but **array order must stay identical** on retries.

### Bookmark writes

| Operation | Request | Possible `outcome` values |
| --- | --- | --- |
| **Create** | `PUT /api/bookmarks` with the normal create body (`update=false`, the default) | `created`, `existing` |
| **Edit** | `PUT /api/bookmarks/:id` with new field values and `sync.base` (plus optional `sync.tags`) | `processed`, `bookmark_missing` |
| **Delete** | Bodyless `DELETE /api/bookmarks/:id` | `deleted`, `bookmark_missing` |

All bookmark receipts share the shape `{ operation_id, bookmark_id, outcome, fields, tags }`.

#### Creating a bookmark

Send a normal `PUT /api/bookmarks` request with `Idempotency-Key` (and `update=false`, the default).
If the URL already exists in the account, the server leaves the existing bookmark untouched and returns `outcome: "existing"` along with its canonical `bookmark_id`.
If the create requests background resolution (`meta`, `episode`, or `archive`), the bookmark row, background job, and sync receipt commit together in one transaction.

#### Editing a bookmark and handling conflicts

Instead of blindly overwriting the whole bookmark, a keyed edit tells the server both **what you want** and **what you started from**.

- Put the new scalar values at the top level of the JSON body.
  Supported scalar fields are `title`, `note`, `summary`, `starred`, `toread`, and `sensitive`.
  Nullable text fields preserve the distinction between `null` and `""`, and `title` must be either `null` or a non-empty string.
- Put the exact starting values for those same scalar fields under `sync.base`.
- Put tag additions and removals under `sync.tags` as `{ "name": "...", "present": true | false }` objects (each case-insensitive tag name at most once, up to 200 per request).
  For a tag-only edit, send an empty `sync.base: {}`.

Example edit request:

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

In a single transaction, the server compares each edited scalar field against the current database value:

| Current server value | Receipt disposition | What happened |
| --- | --- | --- |
| Matches your **requested** value | `already_applied` | No change needed; server already has what you wanted. |
| Matches your **starting** (`base`) value | `applied` | Safe to update; server applied your new value. |
| Differs from **both** | `conflict` | Another device changed this field; server kept its value untouched. |

Example receipt when `note` conflicted but `starred` and the tag succeeded:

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

Key takeaways:

- **Partial success is normal:** A conflict on `note` does not block `starred` or tag changes in the same request.
- **Tag dispositions** are returned in `tags` in the exact same order as `sync.tags`, each as `applied` or `already_applied`.
- **Resolving conflicts:** Keep the conflicting draft locally, pull the latest server value, show both to the user, and submit the resolved value as a **new** operation with a new `Idempotency-Key`.
- **Deleted remotely:** If the bookmark no longer exists on the server, the receipt returns `outcome: "bookmark_missing"` so the client can surface the user's unsent draft without recreating the deleted bookmark.

### Archive writes

| Operation | Request | Possible `outcome` values |
| --- | --- | --- |
| **Capture** | `PUT /api/bookmarks/:id` with only `{"createArchive": true}` or `{"createArchive": {"url": "https://example.org/article"}}` | `archive_created`, `bookmark_missing` |
| **Delete** | Bodyless `DELETE /api/archives/:archive_id` | `archive_deleted`, `archive_missing` |

Archive receipts have the shape `{ operation_id, bookmark_id, archive_id, outcome }`.

- Send archive capture in its own keyed request, separate from other bookmark edits.
  Passing `true` captures the bookmark's own URL.
- A successful capture commits the archive row, capture job, and receipt together; pull the parent bookmark later to see processing status (`ready`, `done`).
- If the parent bookmark is missing on capture, `archive_id` is `null`.
  If the archive is missing on delete, `bookmark_id` is `null`.
- A successful archive deletion appears as the archive disappearing from the next `upsert` of its parent bookmark.
- Deleting a locally downloaded copy on a device does not require a server write.

### Client reconciliation checklist

After sending a keyed write:

1. **If the network fails or times out:** Keep the operation in your outbox and retry the exact same frozen request with the same `Idempotency-Key`.
2. **Once you receive a `200` receipt:** Persist the receipt locally before removing the operation from your outbox.
   If it was a create, remap any local provisional ID to the canonical `bookmark_id` from the receipt.
   If any fields came back as `conflict`, save those drafts for user review.
3. **Refresh your local baseline:** Pull from your last cursor via `GET /api/delta/changes` to bring in the canonical bookmark and child summaries.
   (If that pull fails, retry the pull—never re-send the already-confirmed write.)
   Keep in mind that a receipt reflects the state at write time, so the pull may already include newer edits made afterward.

## How the server keeps sync consistent

You don't need to know the database internals to use the API, but understanding the guarantees helps when reasoning about edge cases.

- **Commit-ordered revisions ([migration 031](../migrations/031.do.sync-change-capture.sql)):** Database triggers capture writes from normal API routes, background workers, and foreign-key cascades in the same transaction.
  Just before commit, a deferred publisher locks the affected account's revision head, assigns strictly increasing revisions, and writes the change index and tombstones.
  Because the lock is held until commit, a slower transaction can never become visible behind a revision a client already passed, and rolled-back transactions publish nothing.
- **Consistent snapshots:** Both `/bootstrap` and `/changes` run inside `REPEATABLE READ` read-only transactions, so the revision head, change index, and bookmark rows always agree.
- **Compact storage and lifetime retention ([migration 032](../migrations/032.do.sync-mutation-receipts.sql)):** The live change index stores only one row per changed bookmark.
  Hard deletes are recorded in `sync_tombstones` (for bookmarks, tags, archives, episodes, and feeds), and keyed write outcomes are stored in `sync_mutation_receipts` with only IDs and dispositions—no bookmark text or tag names.
  Both tombstones and receipts are kept for the lifetime of the account (and deleted when the account is deleted), so a device can stay offline for months and still resume cleanly.
- **Key rotation and resets:** Cursor signing keys are stored separately from login JWT keys.
  Retaining retired signing keys lets existing cursors keep working across key rotations.
  If an account's cursor generation is incremented, clients receive `410 sync_reset_required` and re-bootstrap without losing retained write receipts.

For concrete, executable examples of paging, conflicts, receipt replay, rollbacks, and cascades, see [src/routes/api/delta/sync.test.js](../src/routes/api/delta/sync.test.js).

## Design alternatives and tradeoffs

### Change detection and ordering

- **Timestamp cursor with an ID tie-breaker:** Reuses `updated_at`, but cannot handle transactions that commit after a client has already passed their timestamp, and still requires separate tracking for hard deletes and child-table updates.
- **Commit-ordered revisions per account (chosen):** Clients advance cleanly without time-overlap windows, and different accounts publish concurrently without blocking each other.
  The tradeoff is extra trigger/publisher logic in Postgres and head-lock serialization for concurrent writes within the same account.
- **Append-only change log:** Preserves every intermediate state for audit or replay, but uses more storage and sends redundant history to clients that only need current state.
- **PostgreSQL logical decoding:** Reduces domain triggers, but adds operational overhead (replication slots, durable offsets, and translating raw row events into account-scoped bookmark projections).

### Cursor and payload scope

- **Bookmark projections on one cursor (chosen):** Carrying tags, archives, and episodes on the parent bookmark simplifies bootstrap and lets a replacement list represent child deletion.
  The tradeoff is that a child-only update resends the parent bookmark and its other summaries.
- **Separate streams per resource:** Shrinks payloads when child collections grow large, but forces clients to coordinate multiple cursors, bootstrap ordering, joins, and cascades—and requires stable tag IDs.
- **Separate flag ID sets (starred / unread):** Makes flag-only refreshes compact, but adds another sync boundary to reconcile against deletes, sensitive visibility, and pending edits.

### Write routing and retries

- **Existing resource routes with `Idempotency-Key` (chosen):** Reuses established URLs and gives every operation—including bodyless deletes—one consistent place for the operation ID.
  Each participating route needs an explicit receipt path, and edits carry their starting values under `sync.base`.
- **Dedicated mutation endpoint:** Simplifies batching and makes the offline protocol explicit, but creates a second write surface that must stay aligned with existing validation, auth, and side effects.
- **Operation ID in the request body:** Keeps edit payloads self-contained, but breaks down for bodyless `DELETE` routes.
- **Plain retries without receipts:** Requires minimal server changes, but a lost response leaves the client unable to tell whether a side effect (like an archive capture) already happened, and blind retries can clobber newer edits.

### Concurrent edits

- **Last write wins:** Simplest to implement and requires no conflict UI, but a late offline edit silently overwrites newer changes.
- **Whole-bookmark precondition (ETag / revision):** Easy to implement, but an unrelated change (like starring a bookmark) blocks a note edit that could have applied cleanly.
- **Field-level comparison (chosen):** Independent scalar edits and tag memberships merge cleanly while genuine conflicts wait for user review.
  The tradeoff is that clients must retain starting values and handle partial receipts, and the server must compare and apply atomically.

### Retention and recovery

- **Account-lifetime tombstones and receipts (chosen):** Devices can return after arbitrarily long offline periods and still recover deletes and write outcomes.
  Storage grows with hard deletes and keyed writes, so rows store compact metadata only.
- **Time-limited retention:** Caps storage for a fixed offline window, but expired cursors force re-bootstraps and expired receipts require an explicit "outcome unknown" response so old retries cannot silently re-execute.
