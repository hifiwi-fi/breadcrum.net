---
title: '🔄 Sync API'
layout: 'docs'
---

> **Alpha (unstable):** The sync endpoints and `Idempotency-Key` write extensions may change without notice.

Breadcrum's sync API lets offline-capable clients download an account's library, pull incremental changes and hard deletes, and push edits safely across unreliable connections.
See the [OpenAPI reference](/openapi/) for full request and response schemas.

## Authentication

Authenticate as the account owner with `Authorization: Bearer <token>`.
Exchange a username and password for a token through `POST /api/login`.
All sync responses return `Cache-Control: private, no-store`.

## Pulling a library

The bookmark is the unit of sync.
Each bookmark payload includes its current tags, archive summaries, and episode summaries.
Archive HTML bodies and hydrated episode embeds are fetched on demand from their normal endpoints.
Sensitive bookmarks are always included in pull responses, so clients apply their own visibility toggle locally.

Both pull endpoints accept `per_page` from `1` to `200` (default `20`).
Treat cursors and page tokens as opaque strings, and do not swap a bootstrap `page_token` with a changes `cursor`.

### 1. Bootstrap (initial download)

1. Call `GET /api/delta/bootstrap` without `page_token`.
   Stage the returned `bookmarks` by ID and save the `cursor` from this first response.
2. While `next_page_token` is not `null`, call `GET /api/delta/bootstrap?page_token=<next_page_token>` and stage each page.
3. Once `next_page_token` is `null`, catch up by calling `GET /api/delta/changes?cursor=<saved_cursor>` until `has_more` is `false`.
4. Swap the staged copy in as your local baseline and store the final `next_cursor`.

### 2. Incremental changes

Poll `GET /api/delta/changes?cursor=<cursor>` whenever you want to refresh.
Each entry in `changes` is either:

- `{"op": "upsert", "bookmark": {...}}` — replace your local server copy of that bookmark and its tag, archive, and episode lists.
- `{"op": "delete", "bookmark_id": "..."}` — remove that bookmark and its local children.

Save the page's changes and `next_cursor` together, and keep paging while `has_more` is `true`.
`has_more: false` ends the current pass; changes committed during paging can arrive on the next poll.

### Handling pull errors

- **`401`**: Re-authenticate the user without discarding local data or pending edits.
- **`400 invalid_sync_cursor`**: The token is malformed, belongs to another account, or was sent to the wrong endpoint.
- **`400 FST_ERR_VALIDATION`**: A required query parameter is missing or a query value is outside the schema's limits.
- **`410 sync_reset_required`**: The server pruned a bookmark deletion the client has not seen, or the account's sync generation changed.
  The server retains deletion records for 90 days by default; a cursor does not expire solely because of its age.
  Stage a fresh bootstrap from step 1 while preserving any local unsent edits.

## Pushing changes safely

Sync writes reuse Breadcrum's existing bookmark and archive endpoints.
Include an `Idempotency-Key: <uuid>` header to opt in to a retained receipt; requests without it keep their normal behavior.

Before sending a keyed write for the first time, persist the UUID and frozen request locally.
If the connection drops, retry the exact same request with the same UUID to recover the original `200` receipt without duplicating side effects.
Reusing a UUID for a different request returns `409 Conflict`.

### Bookmark writes

- **Create (`PUT /api/bookmarks` with `update=false`):** Returns `outcome: "created"` or `"existing"` with the canonical `bookmark_id`.
  An existing bookmark keeps its server state untouched.
- **Edit (`PUT /api/bookmarks/:id`):** Send new scalar values (`title`, `note`, `summary`, `starred`, `toread`, `sensitive`) at the top level, their starting values under `sync.base`, and tag additions/removals under `sync.tags` as `{"name": "...", "present": true | false}`.
  Each scalar is compared atomically and returns `applied`, `already_applied`, or `conflict` (leaving unrelated fields in the same request free to apply).
- **Delete (`DELETE /api/bookmarks/:id`):** Bodyless delete returning `outcome: "deleted"` or `"bookmark_missing"`.

Example edit request:

```json
{
  "note": "Updated offline notes",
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

### Archive writes

- **Capture (`PUT /api/bookmarks/:id`):** Send a standalone body of `{"createArchive": true}` (captures the bookmark's URL) or `{"createArchive": {"url": "https://example.org/article"}}`.
  Returns `archive_id` and `outcome: "archive_created"` or `"bookmark_missing"`.
- **Delete (`DELETE /api/archives/:archive_id`):** Bodyless delete returning `outcome: "archive_deleted"` or `"archive_missing"`.

### Reconciling after a write

1. Persist the `200` receipt before removing the operation from your local outbox.
2. Save any `conflict` field drafts for user review and submit resolved values as a new operation with a new `Idempotency-Key`.
3. Pull from your last cursor via `GET /api/delta/changes` to refresh your local baseline.

Related:

- [⌨️ OpenAPI Reference](/openapi/)
- [🔑 Auth Tokens](/docs/account/auth-tokens/)
