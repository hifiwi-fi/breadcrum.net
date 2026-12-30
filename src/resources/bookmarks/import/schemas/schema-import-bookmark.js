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
    'original_url',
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
    original_url: {
      type: 'string',
      nullable: true,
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
