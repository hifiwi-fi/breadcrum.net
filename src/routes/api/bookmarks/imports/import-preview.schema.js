import fp from 'fastify-plugin'
import { schemaImportBookmark } from '#resources/bookmarks/import/schemas/schema-import-bookmark.js'
import { schemaImportJobRead, schemaImportRowError } from '#resources/bookmarks/import/schemas/schema-import-job.js'
import { MAX_IMPORT_ERRORS } from '#resources/bookmarks/import/import-limits.js'

/**
 * @import { FromSchema, JSONSchema } from 'json-schema-to-ts'
 * @typedef {FromSchema<typeof schemaImportPreview>} TypeImportPreview
 */

export const schemaImportPreview = /** @type {const} @satisfies {JSONSchema} */ ({
  $id: 'schema:breadcrum:import:preview',
  type: 'object',
  additionalProperties: false,
  required: ['format', 'total_count', 'valid_count', 'invalid_count', 'duplicate_in_file_count', 'already_existing_count', 'sample_items', 'warnings'],
  properties: {
    format: schemaImportJobRead.properties.format,
    total_count: { type: 'integer', minimum: 0 },
    valid_count: { type: 'integer', minimum: 0 },
    invalid_count: { type: 'integer', minimum: 0 },
    duplicate_in_file_count: { type: 'integer', minimum: 0 },
    already_existing_count: { type: 'integer', minimum: 0 },
    sample_items: { type: 'array', maxItems: 5, items: schemaImportBookmark },
    warnings: { type: 'array', maxItems: MAX_IMPORT_ERRORS, items: schemaImportRowError },
  },
})

export default fp(async function importSchemaLoader (fastify) {
  fastify.addSchema(schemaImportPreview)
  fastify.addSchema(schemaImportJobRead)
}, { name: 'bookmark-imports.schema' })
