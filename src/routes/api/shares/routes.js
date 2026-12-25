import SQL from '@nearform/sql'
import { tenantDb, withTenant } from '#lib/tenant-db.js'
import { readSharedResources } from './shared-resources.js'

/**
 * @import { FastifyPluginAsyncJsonSchemaToTs } from '@fastify/type-provider-json-schema-to-ts'
 * @import { QueryResult } from 'pg'
 * @import { ResourceKind } from './shared-resources.js'
 */

const uuid = /** @type {const} */ ({ type: 'string', format: 'uuid' })
const resourceParams = /** @type {const} */ ({
  type: 'object',
  required: ['resourceId'],
  properties: { resourceId: uuid },
})

/** @type {FastifyPluginAsyncJsonSchemaToTs} */
export default async function shareRoutes (fastify) {
  const preHandler = fastify.auth([fastify.verifyJWT, fastify.notDisabled], { relation: 'and' })
  /** @type {ResourceKind[]} */
  const kinds = ['bookmarks', 'archives']

  for (const kind of kinds) {
    const bookmarks = kind === 'bookmarks'
    const table = bookmarks ? SQL`public.bookmark_shares` : SQL`public.archive_shares`
    const prefix = `/${kind}`

    fastify.get(prefix, {
      preHandler,
      schema: {
        tags: ['shares'],
        querystring: {
          type: 'object',
          properties: { after: uuid, size: { type: 'integer', minimum: 1, maximum: 100, default: 30 } },
        },
      },
    }, async (request, reply) => {
      reply.header('Cache-Control', 'private, no-store')
      const { after, size = 30 } = request.query
      const shares = await readSharedResources(fastify, request.user.id, {
        kind, ...(after ? { after } : {}), size: size + 1,
      })
      const rows = shares[kind]
      const last = rows[size - 1]
      return reply.code(200).send({
        data: rows.slice(0, size).map(({ id, url, title, created_at: createdAt }) => ({
          id, url, title, created_at: createdAt, is_owner: false,
        })),
        next: rows.length > size ? last?.id ?? null : null,
      })
    })

    fastify.get(`${prefix}/:resourceId`, {
      preHandler,
      schema: { tags: ['shares'], params: resourceParams },
    }, async (request, reply) => {
      const userId = request.user.id
      const db = tenantDb(fastify.pg, userId)
      const { rows } = await db.query(SQL`
        select id, recipient_id, breadcrum_sharing.recipient_label(recipient_id) as recipient,
          permission, created_at, expires_at,
          ${bookmarks ? SQL`include_archives` : SQL`false as include_archives`}
        from ${table}
        where resource_id = ${request.params.resourceId} and owner_id = ${userId}
        order by created_at, id
      `)
      return reply.code(200).send({ data: rows })
    })

    fastify.put(`${prefix}/:resourceId`, {
      preHandler,
      schema: {
        tags: ['shares'],
        params: resourceParams,
        body: {
          type: 'object',
          required: ['recipient'],
          additionalProperties: false,
          properties: {
            recipient: { type: 'string', minLength: 1, maxLength: 50 },
            expires_at: { type: 'string', format: 'date-time', nullable: true },
            include_archives: { type: 'boolean', default: false },
          },
        },
      },
    }, async (request, reply) => {
      const { recipient, expires_at: expiry, include_archives: include = false } = request.body
      if (expiry && Date.parse(expiry) <= Date.now()) return reply.badRequest('Expiry must be in the future')
      if (!bookmarks && include) return reply.badRequest('Only bookmark grants can include related archives')

      const userId = request.user.id
      try {
        const outcome = await withTenant(fastify.pg, userId, async client => {
          /** @type {QueryResult<{id: string | null}>} */
          const lookup = await client.query(SQL`select breadcrum_sharing.recipient(${recipient}) as id`)
          const recipientId = lookup.rows[0]?.id
          if (!recipientId) return /** @type {const} */ ({ ok: false, status: 404, message: 'Recipient not found' })
          if (recipientId === userId) return /** @type {const} */ ({ ok: false, status: 400, message: 'Choose another account to share with' })

          const { rows } = await client.query(SQL`
            insert into ${table} (owner_id, resource_id, recipient_id, expires_at${bookmarks ? SQL`, include_archives` : SQL``})
            values (${userId}, ${request.params.resourceId}, ${recipientId}, ${expiry ?? null}${bookmarks ? SQL`, ${include}` : SQL``})
            on conflict (resource_id, recipient_id) do update
            set expires_at = excluded.expires_at${bookmarks ? SQL`, include_archives = excluded.include_archives` : SQL``}
            where ${table}.owner_id = ${userId}
            returning id, recipient_id, permission, created_at, expires_at,
              ${bookmarks ? SQL`include_archives` : SQL`false as include_archives`}
          `)
          if (!rows[0]) return /** @type {const} */ ({ ok: false, status: 404, message: 'Resource not found' })
          return /** @type {const} */ ({ ok: true, grant: rows[0] })
        })
        if (!outcome.ok) {
          if (outcome.status === 400) return reply.badRequest(outcome.message)
          return reply.notFound(outcome.message)
        }
        return reply.code(200).send(outcome.grant)
      } catch (error) {
        if (error && typeof error === 'object' && 'code' in error && (error.code === '23503' || error.code === '42501')) {
          return reply.notFound('Resource not found')
        }
        throw error
      }
    })

    fastify.delete(`${prefix}/:resourceId/:grantId`, {
      preHandler,
      schema: {
        tags: ['shares'],
        params: {
          type: 'object',
          required: ['resourceId', 'grantId'],
          properties: { resourceId: uuid, grantId: uuid },
        },
      },
    }, async (request, reply) => {
      const userId = request.user.id
      const result = await tenantDb(fastify.pg, userId).query(SQL`
        delete from ${table}
        where id = ${request.params.grantId} and resource_id = ${request.params.resourceId} and owner_id = ${userId}
      `)
      if (!result.rowCount) return reply.notFound('Grant not found')
      return reply.code(204).send()
    })
  }
}
