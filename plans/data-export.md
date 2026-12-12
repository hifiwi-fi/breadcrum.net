# Data Export Plan

## Status

Phase 1 uses Option A: an authenticated streaming HTTP download independent of `/api/delta`.
It exports normalized JSON v1 with top-level tag records, full archive content and sensitive bookmarks by default, and switches to omit either.
Phase 1 does not include section selection, bookmark filters beyond the sensitive switch, or alternate formats.
Processing failures are represented without internal diagnostics, and out-of-range database integers use exact decimal strings.
The API, public schema, and account download form are documented in the [account guide](../src/client/docs/account/README.md#data-export).
The alternatives and open decisions below are retained for future phases.

## Goals

- Give every Breadcrum user complete ownership of their data in a lossless, self-describing, machine-readable format.
- Design around a versioned canonical JSON Schema that powers multiformat outputs, starting with a fully expressive JSON v1 format.
- Keep the canonical format clean enough to double as the input contract for a future Data Import feature.
- Allow disabled accounts to export their own data (matching `GET /api/user` and `/api/delta/*`, using `verifyJWT` without `notDisabled`).
- Never leak secrets, credentials, or internal administrative/sync state in exported files.
- Keep format serializers pure ESM JavaScript with no Node-only or database coupling so they can run in the server, a worker, a browser Web Worker, or a CLI.

## Data Inventory

### Included User Content

Every exported record belongs to the authenticated user (`owner_id = request.user.id`).

| Entity | Source Table(s) | Exported Fields | Notes |
| --- | --- | --- | --- |
| `export` (envelope) | Generated | `$schema`, `schema_version`, `format`, `exported_at`, `source` (`service`, `origin`, `version`), `options`, `counts`, optional `sync_revision` | Self-describing metadata header |
| `account` | `users` | `id`, `username`, `email`, `email_confirmed`, `newsletter_subscription`, `default_podcast_feed_id`, `created_at`, `updated_at` | Safe profile snapshot only |
| `tags` | `tags` | `id`, `name`, `created_at`, `updated_at` | Optional if tags are derived solely from `bookmarks[].tags` |
| `podcast_feeds` | `podcast_feeds` | `id`, `title`, `description`, `image_url`, `explicit`, `default_feed`, `created_at`, `updated_at` | Raw stored values without synthesized defaults; excludes `token` |
| `bookmarks` | `bookmarks`, `bookmarks_tags`, `tags` | `id`, `url`, `original_url`, `title`, `note`, `summary`, `starred`, `toread`, `sensitive`, `archive_urls`, `tags` (sorted `string[]`), `done`, `error`, `created_at`, `updated_at` | Includes `original_url` and `error` omitted by `get-bookmarks-query.js` |
| `archives` | `archives` | `id`, `bookmark_id`, `url`, `title`, `site_name`, `excerpt`, `byline`, `direction`, `language`, `published_time`, `length`, `extraction_method`, `done`, `ready`, `error`, `created_at`, `updated_at`, plus optional `html_content` and `text_content` | `length` is Postgres `bigint` and must be coerced to integer |
| `episodes` | `episodes` | `id`, `bookmark_id`, `podcast_feed_id`, `url`, `title`, `type`, `medium`, `size_in_bytes`, `duration_in_seconds`, `mime_type`, `explicit`, `author_name`, `author_url`, `filename`, `ext`, `src_type`, `thumbnail`, `oembed`, `published_time`, `text_content`, `done`, `ready`, `error`, `created_at`, `updated_at` | `size_in_bytes` and `duration_in_seconds` are `bigint`; export stored `oembed` without calling `hydrateEmbed` |

### Explicitly Excluded Data

- **Secrets and credentials**: `users.password`, `users.email_verify_token*`, `users.pending_email_update_token*`, `users.password_reset_token*`, `podcast_feeds.token`, `auth_tokens`, `passkeys`.
- **Internal and moderation fields**: `users.internal_note`, `users.admin`, `users.disabled*`, `users.service_notice_dismissed_hash`, `feature_flags`, `sns`, `email_blackhole`.
- **Derived search vectors**: `bookmarks.tsv`, `archives.tsv`, `episodes.tsv`, `users.tsv`.
- **PR #953 sync state**: `sync_cursor_keys` (32-byte HMAC secrets), `sync_heads`, `sync_bookmark_changes`, `sync_tombstones`, `sync_pending_changes`, `sync_pending_transactions`, `sync_mutation_receipts`.

## Canonical Schema and Multiformat Architecture

### Schema-First Contract

Define a canonical JSON Schema (`schema:breadcrum:export:v1`) in `src/resources/export/schemas/export-v1.schema.js` using `as const @satisfies {JSONSchema}`, `additionalProperties: false`, and required `nullable: true` fields per `AGENTS.md`.
Derive TypeScript/JSDoc types with `FromSchema` so the query layer, aggregator, and every format adapter type-check against the same contract.
Serve the schema publicly at `GET /api/export/schemas/v1.json` (`application/schema+json`, cacheable) and embed that URL as `"$schema"` in every exported JSON file.
Align all shared field names, nullability, raw ISO 8601 timestamps, and deterministic sort orders (`order by t.name, t.id`, `order by a.created_at, a.id`, `order by e.created_at, e.id`) with PR #953's `src/routes/api/delta/sync-schemas.js`.

### Canonical JSON v1 Shape (Normalized Candidate)

```json
{
  "$schema": "https://breadcrum.net/api/export/schemas/v1.json",
  "schema_version": "1.0",
  "format": "breadcrum-json-v1",
  "exported_at": "2026-12-11T18:30:00.000Z",
  "source": {
    "service": "breadcrum.net",
    "origin": "https://breadcrum.net",
    "version": "2026.11.28"
  },
  "options": {
    "sections": ["account", "tags", "podcast_feeds", "bookmarks", "archives", "episodes"],
    "include_sensitive": true,
    "include_archive_content": true,
    "filters": {
      "tag": null,
      "starred": null,
      "toread": null,
      "before": null,
      "after": null
    }
  },
  "counts": {
    "tags": 42,
    "podcast_feeds": 2,
    "bookmarks": 1240,
    "archives": 312,
    "episodes": 85
  },
  "account": {},
  "tags": [],
  "podcast_feeds": [],
  "bookmarks": [],
  "archives": [],
  "episodes": []
}
```

Normalized top-level collections are proposed as the default candidate because `episodes` reference both `bookmark_id` and `podcast_feed_id`, heavy `archives` stay decoupled from lightweight `bookmarks` for streaming and partial exports, and records map directly to foreign-key insertion order for a future importer.
Each bookmark still includes `tags: string[]` inline for ergonomic scripting (`jq`).
Bookmark-nested JSON (matching `GET /api/bookmarks` and `/api/delta`) remains an open alternative to compare below.

### Multiformat Adapter Registry

Each output format registers an adapter in `src/resources/export/formats/registry.js` that consumes a canonical `ExportDataSource` and yields chunks (`AsyncIterable<string | Uint8Array>`):

- `id`: format identifier (e.g. `json`, `ndjson`, `netscape-html`, `csv`, `opml`, `zip`).
- `label` and `description`: UI and OpenAPI display strings.
- `contentType`, `acceptTypes`, and `fileExtension`: HTTP headers, `@fastify/accepts` negotiation, and download filename.
- `schemaId`: canonical JSON Schema reference when applicable (`schema:breadcrum:export:v1` for JSON; `null` for non-JSON formats).
- `lossless`: whether the output can round-trip back into Breadcrum without losing fields.
- `supportedSections`, `supportsArchiveContent`, `supportsPretty`: capability flags so API validation and UI controls stay synchronized automatically.
- `serialize(source, options)`: chunked streaming serializer so large exports never require one monolithic in-memory string.

Planned format sequence:

1. `json` (Phase 1): lossless canonical v1 JSON, streamed incrementally, optional `pretty`.
2. `ndjson`: lossless line-delimited canonical records for large datasets and CLI pipelines.
3. `netscape-html`: `NETSCAPE-Bookmark-file-1` for browser, Pinboard, and Raindrop interoperability (`bookmarks` + `tags`).
4. `csv`: flat spreadsheet export (`bookmarks` + `tags`).
5. `opml`: podcast feed subscriptions (`podcast_feeds`).
6. `zip`: offline bundle with `export.json` plus standalone HTML/Markdown archive files.

## Delivery Architecture Options (Undecided)

Three distinct delivery models are on the table.
All three share the exact same canonical schema (`src/resources/export/schemas/`) and pure-JS format adapters (`src/resources/export/formats/`).

```mermaid
flowchart TD
    S[Canonical Schema + Pure JS Format Adapters<br/>src/resources/export/]
    S --> A[Option A: Single Streaming HTTP<br/>GET /api/export]
    S --> B[Option B: Async pg-boss Worker<br/>POST /api/export + B2/R2]
    S --> C[Option C: Browser Aggregator<br/>/api/delta + IndexedDB/OPFS + Web Worker]
```

### Option A: Single Streaming HTTP Request

- `GET /api/export?format=json&...` streams chunks from `Readable.from(adapter.serialize(...))` through `@fastify/compress` directly to the client with `Content-Disposition: attachment` and `Cache-Control: private, no-store`.
- `GET /api/export/meta` returns counts, estimated archive byte size, and available formats from the registry.
- Keyset-paginates each table in small batches inside a read-only snapshot (or using an `exported_at` cutoff to avoid holding a PgBouncer connection open on slow client reads).
- Guarded with per-user `@fastify/rate-limit`, a Redis per-user concurrency lock (1 active export at a time), and `AbortController` wired to `request.raw` close events.

Pros:

- Zero new infrastructure (no B2/R2/S3, no migrations, no workers).
- Works immediately with `curl` and scripts.
- Simple server-side mental model and fast for typical accounts.

Cons:

- Holds 1 HTTP connection (out of Fly's `hard_limit = 25`) for the duration of a slow download.
- No resumable downloads or true percentage progress bar during generation.
- Poor fit for very large `.zip` bundles or multi-hundred-megabyte archive dumps.

### Option B: Async `pg-boss` Worker + Object Storage

- `POST /api/export` enqueues a `pg-boss` job on the existing `worker` Fly process group (`fly.toml`) and returns a job ID.
- Worker streams output through the format adapter into Backblaze B2, Cloudflare R2, or S3, records metadata in a `data_exports` table (migration `032+`), and notifies the user via `fastify.email` or UI polling.
- Scheduled `pg-boss` cleanup job (following PR #953's `src/workers/sync/cleanup-sync-state.js` pattern) deletes expired objects.

Pros:

- Completely isolates heavy export work from the API process and Fly's 25-connection limit.
- Supports huge accounts, resumable downloads, export history, and server-built `.zip` bundles.

Cons:

- Requires introducing and operating object storage (B2/R2/S3) that Breadcrum does not currently configure.
- Adds a new database table, migration, worker queue, cleanup job, and signed download URL flow.
- Heaviest upfront implementation before validating real export sizes.

### Option C: Browser-Side Sync and Export Aggregator on `/api/delta`

- User logs into Breadcrum, opens Export on `/account/`, and the browser fetches short, bounded paginated JSON responses from `/api/delta/*` into IndexedDB/OPFS (scoped by `user.id`).
- A Web Worker runs the pure-JS format adapters against local browser storage and writes chunks to disk via `showSaveFilePicker()` (Chromium), OPFS `FileSystemSyncAccessHandle` → `File`/`Blob` download (Safari/Firefox), or `Blob(chunks)`.
- Because the aggregator and adapters are pure ESM JavaScript using standard `fetch()`, the same package can also run in Node 26 as a headless CLI exporter.

Pros:

- Zero B2/R2/S3 storage, zero async export tables, zero Fly RAM/connection pressure, and zero long-lived DB transactions.
- Real determinate progress UI and free pause/resume across page reloads or flaky mobile connections.
- Incremental re-exports via `/api/delta/changes`: returning months later only fetches changed bookmarks and new/updated archive bodies.
- Sync once, export locally into multiple formats (JSON, Netscape HTML, CSV, OPML, even client-side ZIP) with zero additional server hits.
- Aligns directly with PR #953 and `plans/tanstack-db-offline-data.md`.

Cons:

- Requires small targeted additions to `/api/delta` (detailed below) so all user data is reachable cleanly.
- Browser storage privacy must be handled explicitly (namespace by `user.id`, clear on logout, default to ephemeral storage with an opt-in local cache toggle).
- Large exports still require chunked serialization in a Web Worker so `JSON.stringify` does not OOM mobile tabs.
- Requires a small CLI wrapper (sharing the same JS aggregator) if `curl`-only headless automation is a priority.

### Quick Comparison

| Dimension | Option A: Streaming HTTP | Option B: Async Worker + B2 | Option C: Browser Aggregator |
| --- | --- | --- | --- |
| New infra required | None | Object storage (B2/R2/S3) | None |
| New DB migration | None | Yes (`data_exports`) | None (reuses PR #953) |
| Fly `app` connection pressure | Medium on slow downloads | None | Very low (short paged reads) |
| Progress and resume | No | Job status polling | Exact progress + page resume |
| Re-export to 2nd format | Re-fetches server | New background job | Instant, 100% local |
| Native `curl` one-liner | Yes | Multi-step poll | Needs Node CLI wrapper |
| Huge archive / ZIP exports | Risky | Strong | Strong (with OPFS/chunking) |

## Overlap With PR #953 (`/api/delta`)

PR #953 (`bret/native-delta-sync`) implements commit-ordered bookmark replication via `GET /api/delta/bootstrap` and `GET /api/delta/changes` plus `migrations/031.do.sync-change-capture.sql`.
It already provides a `(owner_id, id)` index on `bookmarks` (`sync_bookmarks_by_owner_and_id`), `REPEATABLE READ READ ONLY` snapshot reads, `Cache-Control: private, no-store`, and `verifyJWT` without `notDisabled`.

However, `/api/delta` intentionally omits heavy content and non-bookmark tables.
If Option C is chosen, four small, non-breaking improvements make `/api/delta` fully expressive while keeping mobile sync fast and benefiting native offline apps as well:

1. **Add missing lightweight scalar fields to `src/routes/api/delta/sync-read.js`** (either directly or behind `?detail=full`):
   - `bookmark`: `original_url`, `error`.
   - `bookmark.archives[]`: `length` (coerced from `bigint`), `direction`, `language`, `error`.
   - `bookmark.episodes[]`: `podcast_feed_id`, `url`, `title`, `type`, `size_in_bytes`, `duration_in_seconds`, `mime_type`, `explicit`, `author_url`, `filename`, `ext`, `src_type`, `thumbnail`, `error`.
2. **Add `POST /api/delta/hydrate` for batched heavy content**:
   - Accepts capped arrays of `archive_ids` (e.g., max 20) and `episode_ids` (e.g., max 50) and returns `archives` (`id`, `updated_at`, `html_content`, `text_content`) and `episodes` (`id`, `updated_at`, `text_content`, `oembed`).
   - Keeps `/bootstrap` and `/changes` small, avoids re-downloading unchanged article HTML when a bookmark's tags/notes change (client diffs by `id` + `updated_at`), lets users skip HTML bodies cleanly, and avoids N+1 rate-limit hits.
3. **Add `GET /api/delta/meta` for small non-bookmark snapshots and progress metadata**:
   - Returns read-only `account` (including `default_podcast_feed_id`), raw `podcast_feeds` (without `token`), optional `tags` metadata (`id`, `name`, `created_at`, `updated_at`), entity `counts`, `archive_content_bytes`, and integer `sync_revision`.
   - Avoids reusing `GET /api/feeds`, which currently mutates DB via `getOrCreateDefaultFeed()`, drops empty feeds due to `and ep.owner_id = ${userId}` in `src/routes/api/feeds/feeds-query.js`, and overwrites `null` fields with synthesized defaults.
4. **Tune rate limits on `/api/delta/*`**:
   - Ensure per-user rate limits accommodate a full first-time bootstrap plus hydrate batches (e.g., 10,000 bookmarks at `per_page=200` is ~50 bootstrap calls plus hydrate batches) without tripping `@fastify/rate-limit`'s default 100 req/min limit.

## Security, Privacy, and Policy Notes

- **Sensitive bookmarks**: Default `include_sensitive` to `true` for complete backups, with an opt-out toggle for shareable exports.
- **Disabled accounts**: Allow export via `verifyJWT` without `notDisabled`.
- **Feed tokens**: Never include `podcast_feeds.token` in exports by default so backup files do not double as bearer credentials.
- **Browser cache hygiene (Option C)**: Namespace IndexedDB/OPFS by `user.id`, wipe on `/logout`, default to clearing local export storage after download, and make persistent caching an explicit opt-in with a *"Clear local cache"* action.
- **Headers**: Return `Cache-Control: private, no-store` and `X-Content-Type-Options: nosniff` on all export endpoints.

## Account UI and Documentation Sketch

- Add an `<${ExportField} user=${user} />` section to `src/client/account/client.js` (under `src/client/account/export/`), styled consistently with `PasskeysField` and `AuthTokens`.
- Show entity counts and estimated size with vs. without full archive content before starting.
- Populate the format selector dynamically from the format registry metadata, displaying a lossless indicator for round-trip formats.
- Provide toggles for full archive HTML/text, sensitive bookmarks, and JSON pretty-printing (plus cache persistence if Option C is chosen).
- Add user-facing documentation under `src/client/docs/export/` (or `src/client/docs/account/`) covering the canonical JSON v1 schema, `$schema` URL, included/excluded fields, and CLI/API usage.

## Open Decisions to Resolve

1. **Delivery model**: Option A (single streaming HTTP), Option B (async `pg-boss` + B2/R2), Option C (browser aggregator on `/api/delta`), or a hybrid (e.g., Option C for the web UI + Option A or a Node CLI for headless backups)?
2. **PR #953 sequencing**: Should export assume PR #953 merges first and extend `/api/delta`, or stay independent of `/api/delta`?
3. **Canonical JSON shape**: Normalized top-level collections (`account`, `tags`, `podcast_feeds`, `bookmarks`, `archives`, `episodes`, with inline `bookmark.tags`) vs. bookmark-nested (`bookmarks[].archives`, `bookmarks[].episodes`)?
4. **Tag representation**: Include a top-level `tags[]` array with UUIDs and timestamps, or derive tags strictly from `bookmarks[].tags`?
5. **Default archive content**: Should `include_archive_content` default to `true` (complete lossless backup) or `false` (fast, lightweight metadata export)?
6. **Filter scope in Phase 1**: Full-account export only at first, or include partial `sections` and bookmark filters (`tag`, `starred`, `toread`, `before`, `after`) in v1?
7. **Headless / automated backups**: How important is a single `curl` command vs. an official Node CLI script vs. browser-only download for v1?
8. **Scalar fields on `/api/delta` (if Option C)**: Add the extra bookmark/archive/episode scalar fields to the default `/api/delta` projection, or gate them behind `?detail=full`?
