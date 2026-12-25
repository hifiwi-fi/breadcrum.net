import { tagProps } from '#routes/api/tags/schemas/tags-base.js'
import { MAX_IMPORT_ERRORS, MAX_IMPORT_EXTRA_TAGS } from '../import-limits.js'

/**
 * @import { JSONSchema, FromSchema } from 'json-schema-to-ts'
 * @typedef {typeof schemaImportOptions} SchemaImportOptions
 * @typedef {FromSchema<SchemaImportOptions, { keepDefaultedPropertiesOptional: true }>} TypeImportOptions
 * @typedef {typeof schemaImportJobRead} SchemaImportJobRead
 * @typedef {FromSchema<SchemaImportJobRead, { keepDefaultedPropertiesOptional: true }>} TypeImportJobRead
 * @typedef {FromSchema<typeof schemaImportRowError>} TypeImportRowError
 * @typedef {(typeof DETECTED_IMPORT_FORMATS)[number]} TypeImportFormat
 */

const DETECTED_IMPORT_FORMATS = /** @type {const} */ ([
  'pinboard-json',
  'pinboard-xml',
  'netscape-html',
])

export const IMPORT_FORMATS = /** @type {const} */ (['auto', ...DETECTED_IMPORT_FORMATS])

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
      maxItems: MAX_IMPORT_EXTRA_TAGS,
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
    format: { type: 'string', enum: DETECTED_IMPORT_FORMATS },
    filename: { type: 'string', nullable: true },
    options: schemaImportOptions,
    total_count: { type: 'integer', minimum: 0 },
    processed_count: { type: 'integer', minimum: 0 },
    created_count: { type: 'integer', minimum: 0 },
    updated_count: { type: 'integer', minimum: 0 },
    skipped_count: { type: 'integer', minimum: 0 },
    error_count: { type: 'integer', minimum: 0 },
    errors: { type: 'array', items: schemaImportRowError, maxItems: MAX_IMPORT_ERRORS },
    created_at: { type: 'string', format: 'date-time' },
    updated_at: { type: 'string', format: 'date-time' },
    completed_at: { type: 'string', nullable: true, format: 'date-time' },
  },
})
