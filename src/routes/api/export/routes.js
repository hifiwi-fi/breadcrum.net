import { randomUUID } from 'node:crypto'
import { addAbortSignal, Readable } from 'node:stream'
import { finished } from 'node:stream/promises'
import { exportV1Schema, schemaPath, sections } from '#resources/export/schemas/export-v1.schema.js'
import { formatMetadata, formats } from '#resources/export/formats/registry.js'
import { readAccount, readCollections, readSummary } from './export-read.js'

/**
 * @import { FastifyPluginAsyncJsonSchemaToTs } from '@fastify/type-provider-json-schema-to-ts'
 * @import { FastifyRequest } from 'fastify'
 * @import { PoolClient } from 'pg'
 * @import { ExportDataSource, ExportV1 } from '#resources/export/schemas/export-v1.schema.js'
 */

/** @typedef {{ counts: ExportV1['counts'], archive_content_bytes: number, formats: typeof formatMetadata }} ExportMeta */

const downloadTimeoutMs = 120_000
const leaseMs = downloadTimeoutMs + 60_000
const includeSensitiveQuery = /** @type {const} */ ({ type: 'boolean', default: true })

/** @type {FastifyPluginAsyncJsonSchemaToTs} */
export default async function exportRoutes (fastify) {
  const origin = `${fastify.config.TRANSPORT}://${fastify.config.HOST}`
  const schemaUrl = new URL(schemaPath, origin).href

  fastify.addHook('onRequest', async (_request, reply) => {
    reply.header('Cache-Control', 'private, no-store')
    reply.header('X-Content-Type-Options', 'nosniff')
  })

  fastify.get('/schemas/v1.json', {
    schema: { tags: ['export'] },
  }, async (_request, reply) => {
    return reply.code(200)
      .header('Cache-Control', 'public, max-age=86400')
      .type('application/schema+json')
      .send(exportV1Schema)
  })

  const preHandler = fastify.auth([fastify.verifyJWT])
  /** @param {number} max */
  const rateLimit = (max) => ({
    max,
    hook: /** @type {const} */ ('preHandler'),
    timeWindow: '1 minute',
    keyGenerator: (/** @type {FastifyRequest} */ request) => request.user.id,
  })

  fastify.get('/meta', {
    preHandler,
    config: { rateLimit: rateLimit(20) },
    exposeHeadRoute: false,
    schema: {
      tags: ['export'],
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: { include_sensitive: includeSensitiveQuery },
      },
    },
  }, async (request, reply) => {
    const client = await fastify.pg.connect()
    const summary = await (async () => {
      try {
        await client.query('begin read only')
        await client.query("set local statement_timeout = '10s'")
        return await readSummary(client, request.user.id, request.query.include_sensitive ?? true, true)
      } finally {
        await endSnapshot(client)
      }
    })()
    /** @type {ExportMeta} */
    const meta = { ...summary, formats: formatMetadata }
    return reply.code(200).send(meta)
  })

  fastify.get('/', {
    preHandler,
    config: { rateLimit: rateLimit(5) },
    exposeHeadRoute: false,
    schema: {
      tags: ['export'],
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: {
          format: { type: 'string', enum: Object.keys(formats), default: 'json' },
          include_sensitive: includeSensitiveQuery,
          include_archive_content: { type: 'boolean', default: true },
          pretty: { type: 'boolean', default: false },
        },
      },
    },
  }, async (request, reply) => {
    const { id } = request.user
    const { format = 'json', include_sensitive: includeSensitive = true, include_archive_content: includeArchiveContent = true, pretty = false } = request.query
    const adapter = formats[/** @type {keyof typeof formats} */ (format)]
    const cache = fastify.redis['cache']
    if (!cache) throw new Error('Missing Redis cache client')
    const key = `breadcrum:export:active:${id}`
    const lease = randomUUID()
    if (!await cache.set(key, lease, 'PX', leaseMs, 'NX')) {
      return reply.conflict('A data export is already running for this account')
    }

    const disconnect = new AbortController()
    const signal = AbortSignal.any([disconnect.signal, AbortSignal.timeout(downloadTimeoutMs)])
    const onClose = () => disconnect.abort()
    reply.raw.once('close', onClose)
    if (reply.raw.destroyed) onClose()

    /** @type {PoolClient | undefined} */
    let client
    async function cleanup () {
      reply.raw.off('close', onClose)
      if (client) await endSnapshot(client)
      try {
        // An expired lease must not be able to release a subsequent download's lease.
        await cache?.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end", 1, key, lease)
      } catch (err) {
        request.log.warn({ err }, 'Could not release export lease; it will expire')
      }
    }

    let streaming = false
    try {
      signal.throwIfAborted()
      client = await fastify.pg.connect()
      await client.query('begin isolation level repeatable read read only')
      await client.query("set local statement_timeout = '30s'")
      await client.query("set local idle_in_transaction_session_timeout = '120s'")
      await client.query("set local timezone = 'UTC'")
      const exportedAt = new Date().toISOString()
      const account = await readAccount(client, id)
      if (!account) return reply.notFound('User not found')
      const { counts } = await readSummary(client, id, includeSensitive, false)
      signal.throwIfAborted()

      /** @type {ExportDataSource} */
      const source = {
        $schema: schemaUrl,
        schema_version: '1.0',
        format: 'breadcrum-json-v1',
        exported_at: exportedAt,
        source: { service: 'breadcrum.net', origin, version: fastify.pkg.version ?? 'unknown' },
        options: {
          sections: [...sections],
          include_sensitive: includeSensitive,
          include_archive_content: includeArchiveContent,
          filters: { tag: null, starred: null, toread: null, before: null, after: null },
        },
        counts,
        account,
        ...readCollections(client, id, includeSensitive, includeArchiveContent, signal),
      }

      const stream = addAbortSignal(signal, Readable.from(adapter.serialize(source, { pretty }), { objectMode: false }))
      // Cleanup waits for the iterator to unwind, including any in-flight cursor fetch.
      finished(stream, { cleanup: true }).catch(err => {
        if (!signal.aborted) request.log.warn({ err }, 'Export stream failed')
      }).then(cleanup).catch(err => request.log.warn({ err }, 'Export cleanup failed'))
      streaming = true
      const { contentType, fileExtension } = adapter.metadata
      return reply.code(200)
        .type(contentType)
        .header('Content-Disposition', `attachment; filename="breadcrum-export-${exportedAt.slice(0, 10)}.${fileExtension}"`)
        .send(stream)
    } finally {
      if (!streaming) await cleanup()
    }
  })
}

/** @param {PoolClient} client */
async function endSnapshot (client) {
  try {
    await client.query('rollback')
    client.release()
  } catch {
    client.release(true)
  }
}
