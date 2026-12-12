import SQL from '@nearform/sql'
import { DatabaseError } from 'pg'
import { BookmarkImportInputError, MAX_IMPORT_BYTES } from '#resources/bookmarks/import/import-limits.js'
import { cleanImportText } from '#resources/bookmarks/import/normalize-import-bookmarks.js'
import { BookmarkImportOverloadError, parseBookmarkImportOffThread } from '#resources/bookmarks/import/parse-bookmark-import-off-thread.js'

/**
 * @import { FastifyPluginAsyncJsonSchemaToTs } from '@fastify/type-provider-json-schema-to-ts'
 * @import { FastifyInstance, FastifyRequest } from 'fastify'
 * @import { QueryResult } from 'pg'
 * @import { SchemaImportJobRead, TypeImportJobRead, TypeImportOptions } from '#resources/bookmarks/import/schemas/schema-import-job.js'
 * @import { schemaImportPreview } from './import-preview.schema.js'
 * @typedef {Omit<TypeImportJobRead, 'created_at' | 'updated_at' | 'completed_at'> & {
 *   created_at: Date, updated_at: Date, completed_at: Date | null
 * }} ImportJobRow
 */

const jobColumns = SQL`id, status, format, filename, options, total_count, processed_count,
  created_count, updated_count, skipped_count, error_count, errors, created_at, updated_at, completed_at`

const jobSchema = /** @type {const} */ ({ $ref: 'schema:breadcrum:import:job:read' })
const previewSchema = /** @type {const} */ ({ $ref: 'schema:breadcrum:import:preview' })

/**
 * @type {FastifyPluginAsyncJsonSchemaToTs<{
 *   SerializerSchemaOptions: {
 *     references: [SchemaImportJobRead, typeof schemaImportPreview];
 *     keepDefaultedPropertiesOptional: true;
 *     deserialize: [{ pattern: { type: 'string'; format: 'date-time'; }; output: Date | string | null; }];
 *   }
 * }>}
 */
export default async function bookmarkImportRoutes (fastify) {
  const preHandler = fastify.auth([fastify.verifyJWT, fastify.notDisabled], { relation: 'and' })

  fastify.post('/preview', {
    preHandler,
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
    schema: { tags: ['bookmarks'], consumes: ['multipart/form-data'], response: { 200: previewSchema } },
  }, async (request, reply) => {
    const { parsed } = await readUpload(fastify, request)
    const urls = parsed.items.map(({ bookmark }) => bookmark.url)
    /** @type {QueryResult<{ count: number }>} */
    const existing = await fastify.pg.query(SQL`
      select count(distinct url)::integer as count from bookmarks
      where owner_id = ${request.user.id} and url = any(${urls}::text[])
    `)

    return reply.code(200).send({
      format: parsed.format,
      total_count: parsed.total_count,
      valid_count: parsed.items.length,
      invalid_count: parsed.invalid_count,
      duplicate_in_file_count: parsed.duplicate_in_file_count,
      already_existing_count: existing.rows[0]?.count ?? 0,
      sample_items: parsed.items.slice(0, 5).map(({ bookmark }) => bookmark),
      warnings: parsed.errors,
    })
  })

  fastify.post('/', {
    preHandler,
    config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
    schema: { tags: ['bookmarks'], consumes: ['multipart/form-data'], response: { 202: jobSchema } },
  }, async (request, reply) => {
    const userId = request.user.id
    const active = await fastify.pg.query(SQL`
      select 1 from bookmark_imports where owner_id = ${userId} and status in ('queued', 'processing')
    `)
    if (active.rowCount) return reply.conflict('You already have an active bookmark import.')
    const { filename, options, parsed } = await readUpload(fastify, request)
    try {
      const job = await fastify.pg.transact(async client => {
        /** @type {QueryResult<ImportJobRow>} */
        const result = await client.query(SQL`
          insert into bookmark_imports (owner_id, status, format, filename, options, total_count,
            processed_count, skipped_count, error_count, errors, payload)
          values (${userId}, 'queued', ${parsed.format}, ${filename}, ${JSON.stringify(options)}::jsonb,
            ${parsed.total_count}, ${parsed.invalid_count + parsed.duplicate_in_file_count},
            ${parsed.duplicate_in_file_count}, ${parsed.invalid_count}, ${JSON.stringify(parsed.errors)}::jsonb,
            ${JSON.stringify(parsed.items)}::jsonb)
          returning ${jobColumns}
        `)
        const job = result.rows[0]
        if (!job) throw new Error('Bookmark import was not staged')
        // The staged job and its queue message must commit or roll back together.
        const queued = await fastify.importBookmarksQ.send({ importId: job.id, userId, parentRequestId: request.id }, {
          db: { executeSql: (text, values) => client.query(text, values) },
        })
        if (!queued) throw new Error('Bookmark import was not enqueued')
        return job
      })
      return reply.code(202).send(job)
    } catch (err) {
      if (err instanceof DatabaseError && err.code === '23505' && err.constraint === 'bookmark_imports_one_active_per_owner_idx') {
        return reply.conflict('You already have an active bookmark import.')
      }
      throw err
    }
  })

  fastify.get('/', {
    preHandler,
    schema: { tags: ['bookmarks'], response: { 200: { type: 'array', items: jobSchema } } },
  }, async (request, reply) => {
    /** @type {QueryResult<ImportJobRow>} */
    const result = await fastify.pg.query(SQL`
      select ${jobColumns} from bookmark_imports where owner_id = ${request.user.id}
      order by created_at desc, id desc fetch first 20 rows only
    `)
    return reply.code(200).send(result.rows)
  })

  fastify.get('/:id', {
    preHandler,
    schema: {
      tags: ['bookmarks'],
      params: { type: 'object', required: ['id'], properties: { id: { type: 'string', format: 'uuid' } } },
      response: { 200: jobSchema },
    },
  }, async (request, reply) => {
    /** @type {QueryResult<ImportJobRow>} */
    const result = await fastify.pg.query(SQL`
      select ${jobColumns} from bookmark_imports where owner_id = ${request.user.id} and id = ${request.params.id}
    `)
    const job = result.rows[0]
    return job ? reply.code(200).send(job) : reply.notFound('Bookmark import not found.')
  })
}

/** @param {FastifyInstance} fastify @param {FastifyRequest} request */
async function readUpload (fastify, request) {
  if (!request.isMultipart()) throw fastify.httpErrors.unsupportedMediaType('Upload a bookmark export as multipart/form-data.')
  /** @type {Buffer | undefined} */
  let bytes
  let filename = null
  /** @type {unknown} */
  let options = {}
  for await (const part of request.parts()) {
    if (part.type === 'file') {
      bytes = await part.toBuffer()
      if (bytes.length > MAX_IMPORT_BYTES) throw fastify.httpErrors.payloadTooLarge('Bookmark import files are limited to 15 MiB.')
      if (part.fieldname !== 'file') throw fastify.httpErrors.badRequest('Expected a bookmark upload in the file field.')
      filename = part.filename ? cleanImportText(part.filename.slice(0, 255)) : null
    } else {
      if (part.fieldname !== 'options' || part.fieldnameTruncated || part.valueTruncated || typeof part.value !== 'string') {
        throw fastify.httpErrors.badRequest('Invalid bookmark import options field.')
      }
      try {
        options = JSON.parse(part.value)
      } catch {
        throw fastify.httpErrors.badRequest('Invalid bookmark import options JSON.')
      }
    }
  }
  if (!bytes?.length) throw fastify.httpErrors.badRequest('A bookmark export file is required.')
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw fastify.httpErrors.badRequest('Bookmark import options must be a JSON object.')
  }
  const settings = /** @type {TypeImportOptions} */ (options)
  try {
    const parsed = await parseBookmarkImportOffThread(bytes, settings)
    // The parser has validated the options. Store the same clean tag text used during normalization.
    if (settings.extra_tags) settings.extra_tags = settings.extra_tags.map(cleanImportText)
    return { filename, options: settings, parsed }
  } catch (err) {
    if (err instanceof BookmarkImportInputError) throw fastify.httpErrors.badRequest(err.message)
    if (err instanceof BookmarkImportOverloadError) throw fastify.httpErrors.serviceUnavailable(err.message)
    throw err
  }
}
