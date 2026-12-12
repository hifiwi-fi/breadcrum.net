import { readSyncState, readBootstrapPage, readChangesPage } from './sync-read.js'
import { cursorError, readCursor, signCursor } from './sync-cursor.js'
import { bootstrapQuery, changesQuery, bootstrapSchema, changesSchema, deltaBadRequestSchema, cursorErrorSchema } from './sync-schemas.js'

/** @import { FastifyPluginAsyncJsonSchemaToTs } from '@fastify/type-provider-json-schema-to-ts' */

/** @type {FastifyPluginAsyncJsonSchemaToTs} */
export default async function deltaRoutes (fastify) {
  fastify.addHook('onRequest', async (_request, reply) => {
    reply.header('Cache-Control', 'private, no-store')
  })

  fastify.get('/bootstrap', {
    preHandler: fastify.auth([fastify.verifyJWT]),
    schema: {
      tags: ['sync'],
      description: '**Alpha (unstable).** This contract may change without notice. Returns a page of the account’s bookmark library and a cursor for catching up on changes.',
      querystring: bootstrapQuery,
      response: {
        200: bootstrapSchema,
        400: deltaBadRequestSchema,
        410: cursorErrorSchema,
      },
    },
  }, async function bootstrap (request, reply) {
    const { page_token: token, per_page: pageSize } = request.query

    const result = await fastify.pg.transact(async client => {
      await client.query('set transaction isolation level repeatable read read only')

      const { owner, revision, minRevision, key } = await readSyncState(client, request.user.id)

      let prior = null
      if (token) {
        const decoded = await readCursor(client, key, owner, token)
        if (!decoded.ok) return /** @type {const} */ ({ ok: false, error: decoded.error })
        if (decoded.cursor.kind !== 'bootstrap') {
          return /** @type {const} */ ({ ok: false, error: cursorError(400) })
        }
        prior = decoded.cursor
      }

      const start = prior?.start ?? revision
      if (BigInt(start) < BigInt(minRevision) || BigInt(start) > BigInt(revision)) {
        return /** @type {const} */ ({ ok: false, error: cursorError(410) })
      }

      const { bookmarks, nextId } = await readBootstrapPage(
        client,
        owner.ownerId,
        prior?.after ?? null,
        pageSize
      )

      return /** @type {const} */ ({
        ok: true,
        body: {
          bookmarks,
          cursor: signCursor(key, owner, { kind: 'changes', after: start, bound: null }),
          next_page_token: nextId
            ? signCursor(key, owner, { kind: 'bootstrap', start, after: nextId })
            : null,
        },
      })
    })

    if (!result.ok) {
      return reply.code(result.error.statusCode).send({
        code: result.error.code,
        message: result.error.message,
      })
    }

    return reply.code(200).send(result.body)
  })

  fastify.get('/changes', {
    preHandler: fastify.auth([fastify.verifyJWT]),
    schema: {
      tags: ['sync'],
      description: '**Alpha (unstable).** This contract may change without notice. Returns bookmark upserts and hard deletes after the supplied cursor.',
      querystring: changesQuery,
      response: {
        200: changesSchema,
        400: deltaBadRequestSchema,
        410: cursorErrorSchema,
      },
    },
  }, async function changes (request, reply) {
    const { cursor, per_page: pageSize } = request.query

    const result = await fastify.pg.transact(async client => {
      await client.query('set transaction isolation level repeatable read read only')

      const { owner, revision, minRevision, key } = await readSyncState(client, request.user.id)

      const decoded = await readCursor(client, key, owner, cursor)
      if (!decoded.ok) return /** @type {const} */ ({ ok: false, error: decoded.error })
      if (decoded.cursor.kind !== 'changes') {
        return /** @type {const} */ ({ ok: false, error: cursorError(400) })
      }

      const prior = decoded.cursor
      const bound = prior.bound ?? revision
      if (
        BigInt(prior.after) < BigInt(minRevision) ||
        BigInt(prior.after) > BigInt(bound) ||
        BigInt(bound) > BigInt(revision)
      ) {
        return /** @type {const} */ ({ ok: false, error: cursorError(410) })
      }

      const page = await readChangesPage(client, owner.ownerId, prior.after, bound, pageSize)

      return /** @type {const} */ ({
        ok: true,
        body: {
          changes: page.changes,
          next_cursor: signCursor(key, owner, {
            kind: 'changes',
            after: page.after,
            bound: page.hasMore ? bound : null,
          }),
          has_more: page.hasMore,
        },
      })
    })

    if (!result.ok) {
      return reply.code(result.error.statusCode).send({
        code: result.error.code,
        message: result.error.message,
      })
    }

    return reply.code(200).send(result.body)
  })
}
