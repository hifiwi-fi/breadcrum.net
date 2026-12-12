# Bookmark Import Plan

Related issue: [#30 Bookmark imports](https://github.com/hifiwi-fi/breadcrum.net/issues/30).
Sample fixtures: `example-import/`.

## Goals

- Support importing bookmarks starting with the three formats produced by Pinboard export: Pinboard JSON, Pinboard XML (Delicious v1), and Netscape Bookmark HTML.
- Establish strict, versioned JSON Schemas (using `json-schema-to-ts`) for each source format and a single canonical intermediate import bookmark schema so future formats plug in as clean adapters.
- Preserve original bookmark metadata—including `created_at` timestamps, notes, read-later status, and tags—without requiring API throttling workarounds or note-field hacks.
- Process bulk imports reliably and safely in the background via `pg-boss` with dry-run preview, progress polling, per-item error reporting, and multi-tenant isolation.
- Keep default bulk imports safe for workers and external hosts by skipping automatic metadata/archive/episode fan-out and shortener HTTP expansion unless explicitly opted in.

## Research & Prior Art

### SchemaStore & Online Standards

- **SchemaStore (`schemastore.org`)**: No JSON Schema exists in the SchemaStore catalog for Pinboard exports, Delicious XML, Netscape Bookmark HTML, or generic bookmark archives.
- **Pinboard API v1 / Delicious v1**: Documented in prose at `https://pinboard.in/api/` with no official JSON Schema, XSD, or DTD.
  Pinboard preserves Delicious v1 field naming where `description` holds the bookmark title, `extended` holds the user note, and booleans are serialized as `"yes"` / `"no"` strings.
- **Netscape Bookmark File Format (`<!DOCTYPE NETSCAPE-Bookmark-file-1>`)**: De-facto standard used by Chrome, Firefox, Safari, Delicious, and Pinboard, with no formal W3C/WHATWG spec or JSON Schema.
  Files intentionally use unclosed `<DT>`, `<DD>`, and `<p>` tags and support Delicious/Pinboard extensions (`PRIVATE`, `TOREAD`, `TAGS`).
- **XBEL (XML Bookmark Exchange Language)**: Formal XML standard with a DTD (`xbel.sourceforge.net`, referenced by the freedesktop.org Desktop Bookmark Spec).
  Its `<xbel><folder><bookmark href="...">` structure differs from Pinboard/Delicious `<posts><post .../></posts>` XML, making it a candidate future adapter rather than one of the first three formats.

### Issue `#30` Notes & Community Prior Art

- **Issue `#30` body**: Identifies Pinboard as the primary initial import target.
- **[`soulim/bookmarks.txt`](https://github.com/soulim/bookmarks.txt)**: Minimalist plain-text format with one bookmark per line (`URL [optional title]`, separated by a single space).
  Fits naturally as a low-effort future 4th adapter.
- **[`hexdotooo/breadboard`](https://codeberg.org/hexdotooo/breadboard)**: Community-built Pinboard-JSON-to-Breadcrum CLI importer that highlights real migration needs:
  - Preserving original save timestamps and chronological ordering (it had to reverse the array and inject `[Originally saved ...]` into `note` because `PUT /api/bookmarks/` does not accept `created_at`).
  - Optional mapping of Pinboard `shared === "no"` to Breadcrum `sensitive` (must be opt-in because Pinboard's global privacy lock sets `shared: "no"` on every bookmark).
  - Handling Pinboard bookmarklet `<blockquote>...</blockquote>` HTML wrappers inside `extended` notes.
  - Optional tag cleanup transforms (lowercasing tags, normalizing tag separators such as `_` to `-`, and tagging `web.archive.org` URLs).
  - Avoiding automatic archiving on old bookmarks where many links are dead, and avoiding client-side sleep throttling against rate-limited single-bookmark API calls.
- **Multi-tenant hardening (`#960`)**: All new import tables, queries, and worker lookups must scope strictly by `owner_id`.

## Format Analysis (`example-import/`)

All three sample files in `example-import/` contain the same 139 bookmarks and expose concrete format differences:

| Concept | Pinboard JSON | Pinboard XML | Pinboard HTML (Netscape) | Breadcrum Target |
| --- | --- | --- | --- | --- |
| Container | Top-level JSON array `[...]` | `<posts user="...">` with `<post ... />` | `<!DOCTYPE NETSCAPE-Bookmark-file-1>` + `<DL><p><DT><A ...>` | `bookmarks` rows |
| URL | `href` | `href` attribute | `HREF` attribute | `bookmarks.url` + `original_url` |
| Title | `description` | `description` attribute | Decoded `<A>` inner text | `bookmarks.title` (max 255 chars) |
| Note | `extended` (`""` if empty) | `extended` attribute (`""` if empty) | Optional following `<DD>` text | `bookmarks.note` (`null` if empty) |
| Timestamp | `time` (ISO 8601 UTC) | `time` (ISO 8601 UTC) | `ADD_DATE` (Unix epoch seconds string) | `bookmarks.created_at` |
| Read Later | `toread`: `"yes"` \| `"no"` | `toread="yes"` or omitted when false | `TOREAD="1"` or `TOREAD=""` | `bookmarks.toread` |
| Visibility | `shared`: `"yes"` \| `"no"` | `shared="no"` (often omitted when `"yes"`) | `PRIVATE="1"` / `"0"` (inverted) | Ignored by default; optional `sensitive` toggle |
| Tags | `tags` (space-separated) | `tag` (singular, space-separated) | `TAGS` (comma-separated) | `tags` + `bookmarks_tags` |
| Hashes | `hash` (32-hex), `meta` (32-hex) | `hash` (32-hex); `meta` omitted in export | None | Ignored or diagnostic metadata only |

### Edge Cases Observed in the Sample Data

- **Pinboard HTML synthetic `toread` tag**: All 127 `TOREAD="1"` entries in `example-import/pinboard_export.2026.12.11_17.08.html` append a literal `toread` tag to `TAGS="..."` that is absent from the JSON and XML exports.
- **`citext` tag case collisions**: `tags.name` is `citext` with `unique (owner_id, name)` (`migrations/001.do.sql`).
  The sample includes 14 case variants across bookmarks (`Rust`/`rust`, `AI`/`ai`, `Visualization`/`visualization`) as well as emoji and punctuation tags (`⭐`, `📄`, `via:popular`, `lang:en`, `Harry/Draco`, `@read`).
  Duplicate case-insensitive tags on a single bookmark will trigger PostgreSQL's `ON CONFLICT DO UPDATE command cannot affect row a second time` error in `put-tags-query.js` unless deduplicated before insertion.
- **Pinboard placeholder titles**: 19 of 139 entries have Pinboard fetch-failure titles (`Untitled (https://...)`, `(500) https://...`, `(403) https://...`).
- **Title length constraint**: `bookmarks.title` enforces `char_length(title) > 0` and `char_length(title) <= 255`.
  Reuse `getBookmarkCreateTitle` from `src/routes/api/bookmarks/put-bookmarks.js` for Unicode code-point safe truncation with URL fallback.
- **HTML entity decoding**: Link titles and `<DD>` notes contain HTML entities (such as `&#039;`) that must be decoded cleanly.

## JSON Schema Definitions

Use a two-layer schema architecture under `src/resources/bookmarks/import/schemas/`:

1. **Layer 1 (Source Format Schemas)**: Validate raw Pinboard JSON directly, and validate the structured JS output produced by the XML and Netscape HTML parsers.
2. **Layer 2 (Canonical Import Schema)**: Define one normalized bookmark shape emitted by all format adapters before database persistence.

All schemas follow the codebase `json-schema-to-ts` pattern (`/** @type {const} @satisfies {JSONSchema} */`, `nullable: true`, Ajv Draft 7 compatible).

### 1. Pinboard JSON Export (`schema-pinboard-json.js`)

Keep `href` as a non-empty string at the outer file-schema layer so a single invalid legacy URL in a large export is reported as a per-item validation skip rather than rejecting the whole file.

```js
/**
 * @import { JSONSchema, FromSchema } from 'json-schema-to-ts'
 * @typedef {typeof schemaPinboardJsonItem} SchemaPinboardJsonItem
 * @typedef {FromSchema<SchemaPinboardJsonItem>} TypePinboardJsonItem
 * @typedef {typeof schemaPinboardJsonExport} SchemaPinboardJsonExport
 * @typedef {FromSchema<SchemaPinboardJsonExport>} TypePinboardJsonExport
 */

export const schemaPinboardJsonItem = /** @type {const} @satisfies {JSONSchema} */ ({
  type: 'object',
  $id: 'schema:breadcrum:import:pinboard-json:item',
  additionalProperties: true,
  required: ['href'],
  properties: {
    href: {
      type: 'string',
      minLength: 1,
      description: 'Bookmark URL',
    },
    description: {
      type: 'string',
      default: '',
      description: 'Bookmark title (Delicious/Pinboard naming)',
    },
    extended: {
      type: 'string',
      default: '',
      description: 'Extended note or commentary',
    },
    meta: {
      type: 'string',
      pattern: '^([a-fA-F0-9]{32})?$',
      description: 'Pinboard change-detection MD5 signature',
    },
    hash: {
      type: 'string',
      pattern: '^([a-fA-F0-9]{32})?$',
      description: 'MD5 hash of the bookmark URL',
    },
    time: {
      type: 'string',
      format: 'date-time',
      description: 'ISO 8601 UTC save timestamp',
    },
    shared: {
      type: 'string',
      enum: ['yes', 'no'],
      default: 'yes',
      description: 'Public visibility flag in Pinboard',
    },
    toread: {
      type: 'string',
      enum: ['yes', 'no'],
      default: 'no',
      description: 'Read-later flag in Pinboard',
    },
    tags: {
      type: 'string',
      default: '',
      description: 'Space-separated list of tags',
    },
  },
})

export const schemaPinboardJsonExport = /** @type {const} @satisfies {JSONSchema} */ ({
  type: 'array',
  $id: 'schema:breadcrum:import:pinboard-json',
  items: schemaPinboardJsonItem,
})
```

### 2. Pinboard / Delicious XML Parsed Document (`schema-pinboard-xml.js`)

Validates the structured object produced by parsing `<posts user="..."><post ... /></posts>`.

```js
/**
 * @import { JSONSchema, FromSchema } from 'json-schema-to-ts'
 * @typedef {typeof schemaPinboardXmlPost} SchemaPinboardXmlPost
 * @typedef {FromSchema<SchemaPinboardXmlPost>} TypePinboardXmlPost
 * @typedef {typeof schemaPinboardXmlExport} SchemaPinboardXmlExport
 * @typedef {FromSchema<SchemaPinboardXmlExport>} TypePinboardXmlExport
 */

export const schemaPinboardXmlPost = /** @type {const} @satisfies {JSONSchema} */ ({
  type: 'object',
  $id: 'schema:breadcrum:import:pinboard-xml:post',
  additionalProperties: true,
  required: ['href'],
  properties: {
    href: {
      type: 'string',
      minLength: 1,
    },
    time: {
      type: 'string',
      format: 'date-time',
    },
    description: {
      type: 'string',
      default: '',
      description: 'Bookmark title',
    },
    extended: {
      type: 'string',
      default: '',
      description: 'Extended note or commentary',
    },
    tag: {
      type: 'string',
      default: '',
      description: 'Space-separated tags (singular attribute in Pinboard/Delicious XML)',
    },
    hash: {
      type: 'string',
      pattern: '^([a-fA-F0-9]{32})?$',
    },
    meta: {
      type: 'string',
      pattern: '^([a-fA-F0-9]{32})?$',
      description: 'Present in /v1/posts/all API XML, omitted in export XML',
    },
    shared: {
      type: 'string',
      enum: ['yes', 'no'],
      default: 'yes',
      description: 'May be omitted when public',
    },
    toread: {
      type: 'string',
      enum: ['yes', 'no'],
      default: 'no',
      description: 'Omitted in Pinboard XML export when false',
    },
  },
})

export const schemaPinboardXmlExport = /** @type {const} @satisfies {JSONSchema} */ ({
  type: 'object',
  $id: 'schema:breadcrum:import:pinboard-xml',
  additionalProperties: false,
  required: ['user', 'dt', 'tag', 'posts'],
  properties: {
    user: {
      type: 'string',
      nullable: true,
    },
    dt: {
      type: 'string',
      nullable: true,
      description: 'Optional export date attribute from Delicious/Pinboard API',
    },
    tag: {
      type: 'string',
      nullable: true,
      description: 'Optional tag filter attribute from API',
    },
    posts: {
      type: 'array',
      items: schemaPinboardXmlPost,
    },
  },
})
```

### 3. Netscape Bookmark HTML Parsed Document (`schema-netscape-html.js`)

Validates the structured output extracted from `<!DOCTYPE NETSCAPE-Bookmark-file-1>` HTML, covering both flat Pinboard HTML exports and nested browser folder exports.

```js
/**
 * @import { JSONSchema, FromSchema } from 'json-schema-to-ts'
 * @typedef {typeof schemaNetscapeHtmlItem} SchemaNetscapeHtmlItem
 * @typedef {FromSchema<SchemaNetscapeHtmlItem>} TypeNetscapeHtmlItem
 * @typedef {typeof schemaNetscapeHtmlExport} SchemaNetscapeHtmlExport
 * @typedef {FromSchema<SchemaNetscapeHtmlExport>} TypeNetscapeHtmlExport
 */

export const schemaNetscapeHtmlItem = /** @type {const} @satisfies {JSONSchema} */ ({
  type: 'object',
  $id: 'schema:breadcrum:import:netscape-html:item',
  additionalProperties: false,
  required: [
    'href',
    'title',
    'note',
    'add_date',
    'last_modified',
    'private',
    'toread',
    'tags',
    'folders',
  ],
  properties: {
    href: {
      type: 'string',
      minLength: 1,
      description: 'HREF attribute on <A>',
    },
    title: {
      type: 'string',
      description: 'Decoded inner text of <A>',
    },
    note: {
      type: 'string',
      nullable: true,
      description: 'Decoded text of immediately following <DD>, if present',
    },
    add_date: {
      type: 'string',
      nullable: true,
      pattern: '^[0-9]+$',
      description: 'ADD_DATE attribute (Unix epoch seconds; some browsers emit microseconds)',
    },
    last_modified: {
      type: 'string',
      nullable: true,
      pattern: '^[0-9]+$',
      description: 'Optional LAST_MODIFIED attribute from browser exports',
    },
    private: {
      type: 'string',
      nullable: true,
      enum: ['0', '1', '', null],
      description: 'PRIVATE attribute (Pinboard/Delicious extension)',
    },
    toread: {
      type: 'string',
      nullable: true,
      enum: ['0', '1', '', null],
      description: 'TOREAD attribute (Pinboard extension: "1" or "")',
    },
    tags: {
      type: 'string',
      nullable: true,
      description: 'TAGS attribute (comma-separated in Pinboard/Delicious HTML)',
    },
    folders: {
      type: 'array',
      items: { type: 'string', minLength: 1 },
      description: 'Enclosing <H3> folder path (empty for flat Pinboard exports)',
    },
  },
})

export const schemaNetscapeHtmlExport = /** @type {const} @satisfies {JSONSchema} */ ({
  type: 'object',
  $id: 'schema:breadcrum:import:netscape-html',
  additionalProperties: false,
  required: ['title', 'items'],
  properties: {
    title: {
      type: 'string',
      nullable: true,
      description: 'Document <TITLE> (e.g. "Pinboard Bookmarks")',
    },
    items: {
      type: 'array',
      items: schemaNetscapeHtmlItem,
    },
  },
})
```

### 4. Canonical Normalized Import Bookmark (`schema-import-bookmark.js`)

Every format adapter normalizes into this shared target schema before preview or DB persistence.

```js
import { tagProps } from '#routes/api/tags/schemas/tags-base.js'

/**
 * @import { JSONSchema, FromSchema } from 'json-schema-to-ts'
 * @typedef {typeof schemaImportBookmark} SchemaImportBookmark
 * @typedef {FromSchema<SchemaImportBookmark>} TypeImportBookmark
 */

export const schemaImportBookmark = /** @type {const} @satisfies {JSONSchema} */ ({
  type: 'object',
  $id: 'schema:breadcrum:import:bookmark',
  additionalProperties: false,
  required: [
    'url',
    'title',
    'note',
    'tags',
    'toread',
    'starred',
    'sensitive',
    'created_at',
  ],
  properties: {
    url: {
      type: 'string',
      format: 'uri',
    },
    title: {
      type: 'string',
      nullable: true,
      maxLength: 255,
    },
    note: {
      type: 'string',
      nullable: true,
    },
    tags: {
      type: 'array',
      items: tagProps,
    },
    toread: {
      type: 'boolean',
    },
    starred: {
      type: 'boolean',
    },
    sensitive: {
      type: 'boolean',
    },
    created_at: {
      type: 'string',
      nullable: true,
      format: 'date-time',
      description: 'Original bookmark timestamp; falls back to import time when null',
    },
  },
})
```

### 5. Import Options & Job Read Schemas (`schema-import-job.js`)

```js
import { tagProps } from '#routes/api/tags/schemas/tags-base.js'

/**
 * @import { JSONSchema, FromSchema } from 'json-schema-to-ts'
 * @typedef {typeof schemaImportOptions} SchemaImportOptions
 * @typedef {FromSchema<SchemaImportOptions>} TypeImportOptions
 * @typedef {typeof schemaImportJobRead} SchemaImportJobRead
 * @typedef {FromSchema<SchemaImportJobRead>} TypeImportJobRead
 */

export const IMPORT_FORMATS = /** @type {const} */ ([
  'auto',
  'pinboard-json',
  'pinboard-xml',
  'netscape-html',
])

export const IMPORT_DUPLICATE_MODES = /** @type {const} */ ([
  'skip',
  'merge-tags',
  'update',
])

export const IMPORT_STATUSES = /** @type {const} */ ([
  'queued',
  'processing',
  'completed',
  'failed',
  'cancelled',
])

export const schemaImportOptions = /** @type {const} @satisfies {JSONSchema} */ ({
  type: 'object',
  $id: 'schema:breadcrum:import:options',
  additionalProperties: false,
  properties: {
    format: { type: 'string', enum: IMPORT_FORMATS, default: 'auto' },
    duplicate_mode: { type: 'string', enum: IMPORT_DUPLICATE_MODES, default: 'skip' },
    normalize_urls: { type: 'boolean', default: true },
    private_as_sensitive: {
      type: 'boolean',
      default: false,
      description: 'Map Pinboard shared="no" / PRIVATE="1" to Breadcrum sensitive=true',
    },
    lowercase_tags: {
      type: 'boolean',
      default: false,
      description: 'Normalize imported tags to lowercase before deduplication',
    },
    extra_tags: {
      type: 'array',
      items: tagProps,
      default: [],
      description: 'Optional tags added to every imported bookmark',
    },
    folders_as_tags: {
      type: 'boolean',
      default: true,
      description: 'Convert Netscape HTML enclosing <H3> folder names into tags',
    },
    strip_synthetic_toread_tag: {
      type: 'boolean',
      default: true,
      description: 'Remove Pinboard HTML auto-appended "toread" tag when TOREAD="1"',
    },
  },
})

export const schemaImportRowError = /** @type {const} @satisfies {JSONSchema} */ ({
  type: 'object',
  additionalProperties: false,
  required: ['index', 'href', 'reason'],
  properties: {
    index: { type: 'integer', minimum: 0 },
    href: { type: 'string', nullable: true },
    reason: { type: 'string' },
  },
})

export const schemaImportJobRead = /** @type {const} @satisfies {JSONSchema} */ ({
  type: 'object',
  $id: 'schema:breadcrum:import:job:read',
  additionalProperties: false,
  required: [
    'id',
    'status',
    'format',
    'filename',
    'options',
    'total_count',
    'processed_count',
    'created_count',
    'updated_count',
    'skipped_count',
    'error_count',
    'errors',
    'created_at',
    'updated_at',
    'completed_at',
  ],
  properties: {
    id: { type: 'string', format: 'uuid' },
    status: { type: 'string', enum: IMPORT_STATUSES },
    format: { type: 'string', enum: ['pinboard-json', 'pinboard-xml', 'netscape-html'] },
    filename: { type: 'string', nullable: true },
    options: schemaImportOptions,
    total_count: { type: 'integer', minimum: 0 },
    processed_count: { type: 'integer', minimum: 0 },
    created_count: { type: 'integer', minimum: 0 },
    updated_count: { type: 'integer', minimum: 0 },
    skipped_count: { type: 'integer', minimum: 0 },
    error_count: { type: 'integer', minimum: 0 },
    errors: { type: 'array', items: schemaImportRowError },
    created_at: { type: 'string', format: 'date-time' },
    updated_at: { type: 'string', format: 'date-time' },
    completed_at: { type: 'string', nullable: true, format: 'date-time' },
  },
})
```

## Architecture Overview

```mermaid
flowchart TD
    A[Upload File + Options] --> B[Format Detector]
    B --> C1[Pinboard JSON Adapter]
    B --> C2[Pinboard XML Adapter]
    B --> C3[Netscape HTML Adapter]
    C1 --> D[Canonical Normalizer & Validator]
    C2 --> D
    C3 --> D
    D --> E{Dry-Run Preview?}
    E -- Yes --> F[Return Counts, Sample & Warnings]
    E -- No --> G[Insert bookmark_imports + Staged Payload]
    G --> H[Enqueue pg-boss importBookmarks Job]
    H --> I[Worker Processes Chunks in Transactions]
    I --> J[Upsert Bookmarks & Deduplicated Tags]
    J --> K[Update Progress Counters & Errors]
    K --> L[Client Polls GET /api/bookmarks/imports/:id]
```

## Open Decisions to Iterate On

1. **Parser and upload dependencies**
   - Option A (recommended): Add `fast-xml-parser` (XXE-safe XML), `htmlparser2` (fast SAX parser for unclosed Netscape HTML tags), and `@fastify/multipart` (streaming file uploads).
   - Option B: Reuse `jsdom` (already installed) for XML/HTML to avoid new dependencies, accepting significantly higher memory and CPU cost on large exports.
2. **Pinboard `shared` / `PRIVATE` handling**
   - Default `private_as_sensitive: false` so users with Pinboard's global privacy lock do not hide their entire library, while allowing users who used Pinboard's private flag for NSFW/sensitive items to opt in.
3. **Pinboard `<blockquote>` notes and tag cleanup transforms**
   - Decide whether to ship `lowercase_tags` in v1 and defer `<blockquote>` rewriting, separator replacement (`_` to `-`), and `web.archive.org` tagging/extraction until requested.
4. **Limits and quotas**
   - Proposed defaults: `15 MiB` max upload size, `25,000` max bookmarks per import, max 1 active import (`queued` or `processing`) per user at a time, and capped row-level error log (first 100 errors).
5. **Background enrichment (`resolveBookmarkQ`)**
   - Proposed default: `done = true` with zero background metadata/archive/episode jobs during bulk import to avoid hammering external sites, yt-dlp, and workers.
   - Optional follow-up: a separate throttled backfill action for bookmarks with missing/placeholder titles.

## Phased Implementation Plan

### Phase 1: Schemas, Parsers, and Canonical Adapters (`src/resources/bookmarks/import/`)

The directory `src/resources/bookmarks/import/` already exists as an empty folder in the repository.

- Add Layer 1 and Layer 2 schemas under `src/resources/bookmarks/import/schemas/`.
- Add `detect-format.js`:
  - Inspect trimmed leading content (plus optional filename/MIME hint):
    - Leading `[` -> `pinboard-json`.
    - `<!DOCTYPE NETSCAPE-Bookmark-file-1` or `<DL>`/`<DT><A` -> `netscape-html`.
    - `<?xml` or `<posts` -> `pinboard-xml`.
- Add format parsers and adapters:
  - `parse-pinboard-json.js`: Parse JSON, validate via Ajv against `schemaPinboardJsonExport`, and map to canonical items.
  - `parse-pinboard-xml.js`: Parse XML with external entities disabled, normalize single-post vs multi-post arrays, validate against `schemaPinboardXmlExport`, and map to canonical items.
  - `parse-netscape-html.js`: SAX-walk `<TITLE>`, nested `<H3>`/`<DL>` folder stacks, `<A>` attributes + text, and immediately following `<DD>` notes; validate against `schemaNetscapeHtmlExport` and map to canonical items.
- Add `normalize-import-bookmarks.js`:
  - Restrict URLs to `http:` and `https:` protocols (reject `javascript:`, `place:`, `about:`, `chrome:`, `file:` as row-level invalid items).
  - Run deterministic offline URL normalization via `normalizeURL(url, { followShorteners: false, logger })` when `normalize_urls` is enabled, preserving `original_url` when changed.
  - Truncate titles safely to 255 Unicode code points with URL fallback (`getBookmarkCreateTitle`).
  - Map empty notes to `null`.
  - Strip synthetic `toread` tag on Pinboard HTML when `TOREAD="1"` and `strip_synthetic_toread_tag` is enabled.
  - Merge `folders` (when `folders_as_tags` is enabled) and `extra_tags`, trim, filter empty or `> 255` char tags, apply optional `lowercase_tags`, and deduplicate case-insensitively while preserving first-seen casing.
  - Parse `ADD_DATE` handling both 10-digit Unix seconds and 16-digit browser microsecond timestamps.
  - Deduplicate duplicate normalized URLs within the same upload before persistence.
- Add unit tests verifying all three files in `example-import/` normalize to identical 139-item canonical outputs (when `strip_synthetic_toread_tag: true`).

### Phase 2: Database Migration & Core Query Hardening

- Add `migrations/031.do.bookmark-imports.sql` and `migrations/031.undo.bookmark-imports.sql`:
  - Follow lowercase SQL style, `gen_random_uuid()` primary keys, `trigger_set_timestamp()`, and `comment on table` / `comment on column` documentation for every column.
  - Create `bookmark_imports` table:
    - `id uuid primary key default gen_random_uuid()`
    - `owner_id uuid not null references users(id) on delete cascade`
    - `status text not null check (status in ('queued', 'processing', 'completed', 'failed', 'cancelled'))`
    - `format text not null check (format in ('pinboard-json', 'pinboard-xml', 'netscape-html'))`
    - `filename text`
    - `options jsonb not null default '{}'`
    - `total_count integer not null default 0`
    - `processed_count integer not null default 0`
    - `created_count integer not null default 0`
    - `updated_count integer not null default 0`
    - `skipped_count integer not null default 0`
    - `error_count integer not null default 0`
    - `errors jsonb not null default '[]'`
    - `payload jsonb` (staged normalized items, set to `null` upon completion/cancellation to keep history compact)
    - `created_at timestamptz not null default now()`
    - `updated_at timestamptz not null default now()`
    - `completed_at timestamptz`
    - Index on `(owner_id, created_at desc)`.
- Update `src/routes/api/bookmarks/put-bookmark-query.js`:
  - Accept optional `createdAt` (`Date | undefined`) so imported bookmarks preserve their original save date.
  - Keep `done = true` for imported bookmarks.
- Harden `src/resources/tags/put-tags-query.js`:
  - Case-insensitively deduplicate input tags before `insert into tags`.
  - Add `on conflict (bookmark_id, tag_id) do nothing` on `bookmarks_tags` so tag merges are idempotent.

### Phase 3: pg-boss Queue & Background Worker

Follow the existing queue and worker patterns in `src/resources/bookmarks/resolve-bookmark-queue.js`, `src/plugins/shared/pgboss.js`, and `src/plugins/worker/pgboss.js`.

- Add `src/resources/bookmarks/import/import-bookmarks-queue.js`:
  - Queue name: `importBookmarks`.
  - Job payload: `{ importId, userId, parentRequestId }` (small job payload; items loaded from `bookmark_imports.payload`).
  - Configure `retryLimit: 1` and extended `expireInSeconds` (e.g. 900 seconds).
- Register the queue in `src/plugins/shared/pgboss.js` and `src/plugins/shared/pgboss-decorators.d.ts`.
- Add `IMPORT_WORKER_CONCURRENCY` (default `2`) to `src/plugins/worker/pgboss.env-schema.js` and wire the worker in `src/plugins/worker/pgboss.js`.
- Implement `src/workers/bookmarks/import-bookmarks.js`:
  - Verify `bookmark_imports` row belongs to `userId` and transition status `queued` -> `processing`.
  - Process items in transactional chunks of 50–100 bookmarks:
    - Query existing bookmarks for `(owner_id = userId and url = any(...))`.
    - Apply `skip`, `merge-tags`, or `update` behavior.
    - Insert new bookmarks with `created_at` and `done = true`.
    - Update `processed_count`, `created_count`, `updated_count`, `skipped_count`, `error_count`, and capped `errors` after each chunk.
  - Mark `status = 'completed'`, set `completed_at = now()`, and clear `payload = null`.
  - On unrecoverable failure, mark `status = 'failed'`, record diagnostic error, and keep `payload` cleared or bounded.
- Add OpenTelemetry metrics in `src/plugins/shared/otel-metrics.js` for import jobs started/completed/failed and bookmarks imported.

### Phase 4: Fastify API Routes (`src/routes/api/bookmarks/imports/`)

Register under `/api/bookmarks/imports` with `[fastify.verifyJWT, fastify.notDisabled]` and route-specific rate limits.

- Register `@fastify/multipart` plugin in `src/plugins/api/multipart.js` with strict limits (1 file, 15 MiB max size, bounded fields) and co-located `multipart.env-schema.js` if configurable.
- Register import JSON schemas via a schema loader plugin (matching `src/routes/api/bookmarks/schemas/bookmarks.schema.js`).
- Endpoints:
  - `POST /api/bookmarks/imports/preview`: Parse, detect format, validate, normalize, count existing URL collisions for `request.user.id`, and return `{ format, total_count, valid_count, invalid_count, duplicate_in_file_count, already_existing_count, sample_items, warnings }` without mutating data.
  - `POST /api/bookmarks/imports`: Reject with `409 Conflict` if the user already has a `queued` or `processing` import; otherwise parse, stage normalized items in `bookmark_imports`, enqueue `importBookmarks`, and return `202 Accepted` with the job object.
  - `GET /api/bookmarks/imports`: List recent import jobs for `request.user.id` (newest first, omitting `payload`).
  - `GET /api/bookmarks/imports/:id`: Return full job status, progress counts, and capped row errors scoped to `request.user.id`.

### Phase 5: Client UI (`src/client/bookmarks/import/`)

Follow existing DOMStack v12, Preact/HTM, and TanStack Query patterns.

- Add `src/client/bookmarks/import/{page.js, page.vars.js, client.js, style.css}` and add navigation links from `/account/` and `/bookmarks/`.
- Implement a 3-step flow:
  1. **File selection**: File input / drag-and-drop for `.json,.xml,.html,.htm` plus format dropdown (`Auto-detect`, `Pinboard JSON`, `Pinboard XML`, `Netscape HTML`).
  2. **Preview & options**: Submit file to `POST /api/bookmarks/imports/preview`, display detected format, item counts (new, already existing, invalid), a preview table of the first 5 normalized bookmarks, and option controls (`duplicate_mode`, `normalize_urls`, `private_as_sensitive`, `lowercase_tags`, `extra_tags`).
  3. **Live progress & results**: Submit to `POST /api/bookmarks/imports`, poll `GET /api/bookmarks/imports/:id` via TanStack Query `refetchInterval` while `queued`/`processing`, show progress bar and final counts, display any row-level error list, and link to `/bookmarks/`.
- Render a compact **Recent Imports** history list below the form using `GET /api/bookmarks/imports`.

### Phase 6: Testing & Validation

- **Unit tests** (`src/resources/bookmarks/import/*.test.js`):
  - Parity test across all three files in `example-import/` asserting identical 139-item canonical output.
  - Edge cases: malformed JSON/XML/HTML, XXE payloads, invalid protocols (`javascript:`, `place:`), `>255` char titles, `citext` case-duplicate tags on a single bookmark, HTML entity decoding, nested Netscape `<H3>` folders, missing optional XML attributes (`toread`, `shared`, `meta`), microsecond `ADD_DATE`, and intra-file URL duplicates.
- **API & worker integration tests**:
  - Preview and full import execution for JSON, XML, and HTML.
  - `skip`, `merge-tags`, and `update` duplicate modes.
  - Preservation of `created_at` timestamps and cursor pagination order.
  - Multi-tenant isolation (User B cannot read or trigger imports for User A).
  - Concurrent-import `409 Conflict` guard and size/count limits.
- **Playwright E2E tests** (`playwright/bookmark-import.spec.js`):
  - Upload a fixture export on `/bookmarks/import/`, inspect preview counts, run import, wait for completion, and confirm bookmarks appear on `/bookmarks/` with tags, notes, and timestamps intact.

## Risks & Edge Cases

- **XML security (XXE / billion laughs)**: Must disable DTD/external entity expansion in the XML parser and enforce upload size limits before parsing.
- **Memory spikes on large files**: Parsing 15 MiB files and staging JSONB payloads requires keeping job concurrency low (`IMPORT_WORKER_CONCURRENCY=2`) and clearing `bookmark_imports.payload` immediately upon completion.
- **URL normalization changes**: Normalizing URLs (`utm_*` stripping, `twitter.com` -> `x.com`, `youtu.be` -> `www.youtube.com/watch?v=...`) can merge two distinct source URLs into one; the normalizer must detect and count intra-file collisions cleanly.
- **Cursor pagination tie-breaking**: Pinboard exports with identical second-resolution timestamps should preserve stable ordering and remain compatible with Breadcrum's cursor queries.
- **PostgreSQL `citext` tag conflicts**: Any case-insensitive duplicate tag within the same `INSERT ... ON CONFLICT DO UPDATE` statement will fail the whole chunk transaction if not deduplicated up front.

## Verification Checklist

- `pnpm run test:eslint`
- `pnpm run test:tsc`
- `node --test --test-reporter=dot src/resources/bookmarks/import/*.test.js`
- `pnpm run test:node`
- `pnpm run test:knip`
- `pnpm run build`
- `pnpm run test:playwright`

## Future Formats (Post-v1)

The two-layer schema and canonical adapter architecture enables straightforward follow-up adapters without changing the DB, queue, worker, or UI pipeline:

- `bookmarks.txt` (`URL [title]` per line, from issue `#30`)
- Chrome / Firefox native JSON bookmark backups
- XBEL (`<xbel>` XML)
- Pocket / Instapaper / Raindrop CSV exports
- Breadcrum native JSON export (round-trip backup/restore)
