import { tenantDb } from '#lib/tenant-db.js'
import SQL from '@nearform/sql'
import { apiKeyPrefix, hashToken, isApiKey } from '#lib/auth-tokens.js'

/**
 * @import { FastifyPluginAsyncJsonSchemaToTs } from '@fastify/type-provider-json-schema-to-ts'
 * @import { QueryResult } from 'pg'
 */

/**
 *
 * @type {FastifyPluginAsyncJsonSchemaToTs}
 * @returns {Promise<void>}
 */
export default async function logoutRoute (fastify, _opts) {
  fastify.post(
    '/',
    {
      schema: {
        tags: ['auth'],
        response: {
          200: {
            type: 'object',
            required: ['logged_out'],
            properties: {
              logged_out: { type: 'boolean' },
            },
          },
        },
      },
    },
    async function (request, reply) {
      let loggedOut = false
      const bearer = /^bearer ([^ ]+)$/i.exec(request.headers.authorization ?? '')?.[1]

      if (bearer?.startsWith(apiKeyPrefix)) {
        if (isApiKey(bearer)) {
          try {
            /** @type {QueryResult<{jti: string, owner_id: string}>} */
            const lookup = await fastify.pg.query(SQL`
              select jti, owner_id from breadcrum_auth.api_key(${hashToken(bearer)})
            `)
            const token = lookup.rows[0]
            if (token) {
              await tenantDb(fastify.pg, token.owner_id).query(SQL`
                delete from auth_tokens
                where jti = ${token.jti} and owner_id = ${token.owner_id} and source = 'api';
              `)
              loggedOut = true
              request.log.info(`Deleted API key ${token.jti} for ${token.owner_id}`)
            }
          } catch (err) {
            request.log.error(new Error('Error deleting API key from db', { cause: err }))
          }
        }
      } else {
        let validJWT
        try {
          await request.jwtVerify()
          validJWT = request.user
        } catch (err) {
          request.log.warn({ err }, 'Invalid JWT received')
        }

        if (validJWT) {
          loggedOut = true
          try {
            const query = SQL`
            delete from auth_tokens
            where jti = ${validJWT.jti} and owner_id = ${validJWT.id};
            `

            await tenantDb(fastify.pg, validJWT.id).query(query)
            request.log.info(`Deleted ${validJWT.jti} for ${validJWT.username}`)
          } catch (err) {
            request.log.error(new Error('Error deleting JWT from db', { cause: err }))
          }
        }
      }

      reply.deleteJWTCookie() // clear the cookie

      return {
        logged_out: loggedOut,
      }
    }
  )
}
