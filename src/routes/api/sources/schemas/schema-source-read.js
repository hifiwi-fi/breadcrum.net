/** @import { FromSchema, JSONSchema } from 'json-schema-to-ts' */
import { sourceProperties } from './source-base.js'

const uuid = /** @type {const} */ ({ type: 'string', format: 'uuid' })
const nullableDate = /** @type {const} */ ({ type: 'string', format: 'date-time', nullable: true })

/** @typedef {FromSchema<typeof schemaSourceRead>} TypeSourceRead */
export const schemaSourceRead = /** @type {const} @satisfies {JSONSchema} */ ({
  type: 'object',
  additionalProperties: false,
  required: [
    'id', 'source_id', 'feed_url', 'site_url', 'title', 'format', 'enabled',
    'baseline_completed_at', 'last_polled_at', 'last_success_at', 'next_poll_at',
    'last_error', 'last_warning', 'quarantined_until', 'disabled',
  ],
  properties: {
    ...sourceProperties,
    id: uuid,
    source_id: uuid,
    enabled: { type: 'boolean' },
    baseline_completed_at: nullableDate,
    last_polled_at: nullableDate,
    last_success_at: nullableDate,
    next_poll_at: {
      type: 'string',
      format: 'date-time',
      description: 'Earliest scheduled poll time, accounting for quarantine if this follow and source are enabled.',
    },
    last_error: { type: 'string', nullable: true },
    last_warning: { type: 'string', nullable: true },
    quarantined_until: nullableDate,
    disabled: { type: 'boolean' },
  },
})

/** @typedef {FromSchema<typeof schemaSourceList>} TypeSourceList */
export const schemaSourceList = /** @type {const} @satisfies {JSONSchema} */ ({
  type: 'object',
  additionalProperties: false,
  required: ['sources', 'count', 'limit'],
  properties: {
    sources: { type: 'array', items: schemaSourceRead },
    count: { type: 'integer', minimum: 0 },
    limit: { type: 'integer', minimum: 1 },
  },
})
