/** @import { FromSchema, JSONSchema } from 'json-schema-to-ts' */
import { sourceProperties, sourceUrl } from './source-base.js'

/** @typedef {FromSchema<typeof schemaSourceDiscover>} TypeSourceDiscover */
export const schemaSourceDiscover = /** @type {const} @satisfies {JSONSchema} */ ({
  type: 'object',
  additionalProperties: false,
  maxProperties: 1,
  required: ['url'],
  properties: { url: sourceUrl },
})

/** @typedef {FromSchema<typeof schemaSourceCandidate>} TypeSourceCandidate */
export const schemaSourceCandidate = /** @type {const} @satisfies {JSONSchema} */ ({
  type: 'object',
  additionalProperties: false,
  required: ['feed_url', 'site_url', 'title', 'description', 'format'],
  properties: {
    ...sourceProperties,
    description: { type: 'string', nullable: true },
  },
})

/** @typedef {FromSchema<typeof schemaSourceDiscoveryResponse>} TypeSourceDiscoveryResponse */
export const schemaSourceDiscoveryResponse = /** @type {const} @satisfies {JSONSchema} */ ({
  type: 'object',
  additionalProperties: false,
  required: ['candidates'],
  properties: { candidates: { type: 'array', items: schemaSourceCandidate } },
})
