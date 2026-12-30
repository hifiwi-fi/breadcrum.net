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
