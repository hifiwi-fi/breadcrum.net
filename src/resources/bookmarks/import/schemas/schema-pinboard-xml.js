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
