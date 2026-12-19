/** @import { FromSchema, JSONSchema } from 'json-schema-to-ts' */
import { sourceUrl } from './source-base.js'

/** @typedef {FromSchema<typeof schemaSourceCreate>} TypeSourceCreate */
export const schemaSourceCreate = /** @type {const} @satisfies {JSONSchema} */ ({
  type: 'object',
  additionalProperties: false,
  maxProperties: 1,
  required: ['feed_url'],
  properties: { feed_url: sourceUrl },
})

/** @typedef {FromSchema<typeof schemaSourceUpdate>} TypeSourceUpdate */
export const schemaSourceUpdate = /** @type {const} @satisfies {JSONSchema} */ ({
  type: 'object',
  additionalProperties: false,
  maxProperties: 1,
  required: ['enabled'],
  properties: { enabled: { type: 'boolean' } },
})

/** @typedef {FromSchema<typeof schemaSourceConflict>} TypeSourceConflict */
export const schemaSourceConflict = /** @type {const} @satisfies {JSONSchema} */ ({
  type: 'object',
  additionalProperties: false,
  required: ['statusCode', 'error', 'code', 'message', 'limit'],
  properties: {
    statusCode: { type: 'integer', const: 409 },
    error: { type: 'string', const: 'Conflict' },
    code: { type: 'string', enum: ['SOURCE_ALREADY_FOLLOWED', 'SOURCE_LIMIT_REACHED'] },
    message: { type: 'string' },
    limit: { type: 'integer', minimum: 1 },
  },
})
