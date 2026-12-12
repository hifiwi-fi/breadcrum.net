/** @import { JSONSchema } from 'json-schema-to-ts' */

export const pgbossEnvSchema = /** @type {const} @satisfies {JSONSchema} */ ({
  properties: {
    EPISODE_WORKER_CONCURRENCY: { type: 'integer', minimum: 1, default: 2 },
    ARCHIVE_WORKER_CONCURRENCY: { type: 'integer', minimum: 1, default: 2 },
    BOOKMARK_WORKER_CONCURRENCY: { type: 'integer', minimum: 1, default: 2 },
    AUTH_TOKEN_RETENTION_DAYS: { type: 'integer', minimum: 1, default: 365 },
    SOURCE_RESOLVER_EGRESS_RESTRICTED: { type: 'boolean', default: false },
    SOURCE_POLL_INTERVAL_SECONDS: { type: 'integer', minimum: 900, maximum: 86400, default: 900 },
    SOURCE_POLL_BATCH_SIZE: { type: 'integer', minimum: 1, maximum: 100, default: 30 },
    SOURCE_POLL_WORKER_CONCURRENCY: { type: 'integer', minimum: 1, maximum: 8, default: 2 },
    SOURCE_DELIVERY_WORKER_CONCURRENCY: { type: 'integer', minimum: 1, maximum: 16, default: 2 },
    SOURCE_MAX_PARSED_ENTRIES: { type: 'integer', minimum: 1, maximum: 300, default: 300 },
    SOURCE_MAX_NEW_ENTRIES: { type: 'integer', minimum: 1, maximum: 200, default: 100 },
    SOURCE_MAX_DELIVERIES_PER_POLL: { type: 'integer', minimum: 1, maximum: 50, default: 25 },
    SOURCE_ROLLING_BOOKMARK_LIMIT: { type: 'integer', minimum: 1, maximum: 200, default: 100 },
    SOURCE_QUARANTINE_AFTER_POLLS: { type: 'integer', minimum: 2, maximum: 20, default: 3 },
    SOURCE_QUARANTINE_SECONDS: { type: 'integer', minimum: 900, maximum: 86400, default: 3600 },
    SOURCE_FETCH_HEADER_TIMEOUT_MS: { type: 'integer', minimum: 100, maximum: 20000, default: 8000 },
    SOURCE_FETCH_BODY_TIMEOUT_MS: { type: 'integer', minimum: 100, maximum: 30000, default: 10000 },
    SOURCE_FETCH_MAX_BYTES: { type: 'integer', minimum: 1024, maximum: 2097152, default: 2097152 },
    SOURCE_ORPHAN_RETENTION_SECONDS: { type: 'integer', minimum: 3600, maximum: 2592000, default: 604800 },
  },
  required: [],
})
