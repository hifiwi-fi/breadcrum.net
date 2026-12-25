/** @import { JSONSchema } from 'json-schema-to-ts' */

export const pgbossEnvSchema = /** @type {const} @satisfies {JSONSchema} */ ({
  properties: {
    EPISODE_WORKER_CONCURRENCY: { type: 'integer', minimum: 1, default: 2 },
    ARCHIVE_WORKER_CONCURRENCY: { type: 'integer', minimum: 1, default: 2 },
    BOOKMARK_WORKER_CONCURRENCY: { type: 'integer', minimum: 1, default: 2 },
    AUTH_TOKEN_RETENTION_DAYS: { type: 'integer', minimum: 1, default: 365 },
  },
  required: [],
})

export const geoipRefreshEnvSchema = /** @type {const} @satisfies {JSONSchema} */ ({
  properties: {
    GEOIP_REFRESH_ENABLED: { type: 'boolean', default: false },
    GEOIP_REFRESH_CRON: { type: 'string', default: '0 5 * * *' },
    MAXMIND_ACCOUNT_ID: { type: 'string' },
    MAXMIND_LICENSE_KEY: { type: 'string' },
    GEOIP_B2_WRITE_ACCESS_KEY_ID: { type: 'string' },
    GEOIP_B2_WRITE_SECRET_ACCESS_KEY: { type: 'string' },
  },
  required: [],
})
