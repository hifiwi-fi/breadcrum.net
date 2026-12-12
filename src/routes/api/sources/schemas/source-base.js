/** @import { FromSchema, JSONSchema } from 'json-schema-to-ts' */

export const sourceUrl = /** @type {const} @satisfies {JSONSchema} */ ({
  type: 'string',
  format: 'uri',
  pattern: '^[Hh][Tt][Tt][Pp][Ss]?://',
  maxLength: 2048,
})

export const sourceProperties = /** @type {const} */ ({
  feed_url: sourceUrl,
  site_url: { type: 'string', nullable: true },
  title: { type: 'string', nullable: true },
  format: { type: 'string', enum: ['rss', 'atom'] },
})

/** @typedef {FromSchema<typeof schemaSourceParams>} TypeSourceParams */
export const schemaSourceParams = /** @type {const} @satisfies {JSONSchema} */ ({
  type: 'object',
  additionalProperties: false,
  required: ['id'],
  properties: { id: { type: 'string', format: 'uuid' } },
})
