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
// Leave room in the shared PostgreSQL pool for authentication and ordinary API traffic.
const maxConcurrentDownloads = 2
const includeSensitiveQuery = /** @type {const} */ ({ type: 'boolean', default: true })
const metaQueryProperties = { include_sensitive: includeSensitiveQuery }
const exportQueryProperties = /** @type {const} */ ({
  format: { type: 'string', enum: Object.keys(formats), default: 'json' },
  include_sensitive: includeSensitiveQuery,
  include_archive_content: { type: 'boolean', default: true },
  pretty: { type: 'boolean', default: false },
})

/** @param {object} properties */
function rejectUnknownQueryParameters (properties) {
  // Fastify's AJV defaults strip unknown properties, which could silently ignore a privacy opt-out.
  return async (/** @type {FastifyRequest} */ request) => {
    if (Object.keys(request.query ?? {}).some(key => !Object.hasOwn(properties, key))) {
      throw Object.assign(new Error('Unknown export query parameter'), { statusCode: 400 })
    }
  }
}

/** @type {FastifyPluginAsyncJsonSchemaToTs} */
export default async function exportRoutes (fastify) {
  const origin = `${fastify.config.TRANSPORT}://${fastify.config.HOST}`
  const schemaUrl = new URL(schemaPath, origin).href
  let activeDownloads = 0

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
    preValidation: rejectUnknownQueryParameters(metaQueryProperties),
    preHandler,
    config: { rateLimit: rateLimit(20) },
    exposeHeadRoute: false,
    schema: {
      tags: ['export'],
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: metaQueryProperties,
      },
    },
  }, async (request, reply) => {
    const client = await fastify.pg.connect()
    const closeSnapshot = trackSnapshot(client)
    try {
      await client.query('begin read only')
      await client.query("set local statement_timeout = '10s'")
      const summary = await readSummary(client, request.user.id, request.query.include_sensitive ?? true, true)
      /** @type {ExportMeta} */
      const meta = { ...summary, formats: formatMetadata }
      return reply.code(200).send(meta)
    } finally {
      await closeSnapshot()
    }
  })

  fastify.get('/', {
    preValidation: rejectUnknownQueryParameters(exportQueryProperties),
    preHandler,
    config: { rateLimit: rateLimit(5) },
    exposeHeadRoute: false,
    schema: {
      tags: ['export'],
      querystring: {
        type: 'object',
        additionalProperties: false,
        properties: exportQueryProperties,
      },
    },
  }, async (request, reply) => {
    const { id } = request.user
    const { format = 'json', include_sensitive: includeSensitive = true, include_archive_content: includeArchiveContent = true, pretty = false } = request.query
    const adapter = formats[/** @type {keyof typeof formats} */ (format)]
    const cache = fastify.redis['cache']
    if (!cache) throw new Error('Missing Redis cache client')
    if (activeDownloads >= maxConcurrentDownloads) {
      return reply.header('Retry-After', '10').serviceUnavailable('Data exports are busy; retry shortly')
    }
    activeDownloads++

    const key = `breadcrum:export:active:${id}`
    const lease = randomUUID()
    const abort = new AbortController()
    const deadline = AbortSignal.timeout(downloadTimeoutMs)
    const signal = AbortSignal.any([abort.signal, deadline])
    const interrupted = Promise.withResolvers()
    const onClose = () => { if (!reply.raw.writableFinished) abort.abort() }
    let streaming = false
    let acquiredLease = false
    /** @type {(() => Promise<void>) | undefined} */
    let closeSnapshot
    const onAbort = () => {
      interrupted.resolve(undefined)
      if (reply.raw.destroyed || reply.raw.writableFinished) return
      if (streaming) reply.raw.destroy()
      else if (deadline.aborted && !reply.sent) reply.gatewayTimeout('Data export timed out')
    }
    reply.raw.once('close', onClose)
    signal.addEventListener('abort', onAbort, { once: true })
    if (reply.raw.destroyed) onClose()

    async function deleteLease () {
      try {
        // An expired lease must not be able to release a subsequent download's lease.
        await cache?.eval("if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end", 1, key, lease)
      } catch (err) {
        request.log.warn({ err }, 'Could not release export lease; it will expire')
      }
    }

    async function releaseDownload () {
      reply.raw.off('close', onClose)
      signal.removeEventListener('abort', onAbort)
      activeDownloads--
      if (acquiredLease) await deleteLease()
    }

    try {
      signal.throwIfAborted()
      // A stalled Redis command must not hold a local download slot past cancellation.
      const acquisition = cache.set(key, lease, 'PX', leaseMs, 'NX').then(async result => {
        if (result !== 'OK') return
        if (signal.aborted) await deleteLease()
        else acquiredLease = true
      })
      await Promise.race([acquisition, interrupted.promise])
      signal.throwIfAborted()
      if (!acquiredLease) return reply.conflict('A data export is already running for this account')
      const client = await fastify.pg.connect()
      closeSnapshot = trackSnapshot(client, err => {
        request.log.warn({ err }, 'Export database connection failed')
        abort.abort(err)
      })
      signal.throwIfAborted()
      await client.query('begin isolation level repeatable read read only')
      await client.query("set local statement_timeout = '30s'")
      await client.query("set local idle_in_transaction_session_timeout = '120s'")
      await client.query("set local timezone = 'UTC'")
      signal.throwIfAborted()
      const exportedAt = new Date().toISOString()
      const account = await readAccount(client, id)
      signal.throwIfAborted()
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
      const snapshotDone = finished(stream, { cleanup: true }).catch(err => {
        if (!signal.aborted) request.log.warn({ err }, 'Export stream failed')
        abort.abort(err)
      }).then(closeSnapshot)
      const responseDone = finished(reply.raw, { cleanup: true, readable: false }).catch(err => abort.abort(err))
      // Return the database connection as soon as the cursor unwinds, but hold the lease
      // and enforce the deadline until the compressed HTTP response finishes or closes.
      Promise.allSettled([snapshotDone, responseDone]).then(releaseDownload)
        .catch(err => request.log.warn({ err }, 'Export cleanup failed'))
      streaming = true
      const { contentType, fileExtension } = adapter.metadata
      return reply.code(200)
        .type(contentType)
        .header('Content-Disposition', `attachment; filename="breadcrum-export-${exportedAt.slice(0, 10)}.${fileExtension}"`)
        .send(stream)
    } catch (err) {
      if (signal.aborted && (reply.sent || reply.raw.destroyed)) return reply
      throw err
    } finally {
      if (!streaming) {
        try {
          await closeSnapshot?.()
        } finally {
          await releaseDownload()
        }
      }
    }
  })
}

/** @param {PoolClient} client @param {(err: Error) => void} [onFailure] */
function trackSnapshot (client, onFailure) {
  let broken = false
  const onError = (/** @type {Error} */ err) => {
    broken = true
    onFailure?.(err)
  }
  // pg-pool only handles connection errors while the client is idle in the pool.
  client.on('error', onError)
  return async () => {
    try {
      if (!broken) await client.query('rollback')
    } catch {
      broken = true
    } finally {
      client.off('error', onError)
      client.release(broken)
    }
  }
}
