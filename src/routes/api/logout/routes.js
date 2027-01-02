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
            const results = await fastify.pg.query(SQL`
              delete from auth_tokens
              where token_hash = ${hashToken(bearer)} and source = 'api'
              returning jti, owner_id;
            `)
            const deleted = results.rows[0]
            if (deleted) {
              loggedOut = true
              request.log.info(`Deleted API key ${deleted.jti} for ${deleted.owner_id}`)
            }
          } catch (err) {
            request.log.error(new Error('Error deleting API key from db', { cause: err }))
          }
        }
      } else {
        let validJWT
        try {
          validJWT = await request.jwtVerify()
        } catch (err) {
          request.log.warn({ err }, 'Invalid JWT received')
        }

        if (validJWT) {
          loggedOut = true
          try {
            const query = SQL`
            delete from auth_tokens
            where jti = ${/* @ts-ignore */
              validJWT?.jti} and owner_id = ${validJWT?.id};
            `

            await fastify.pg.query(query)
            // @ts-ignore
            request.log.info(`Deleted ${validJWT?.jti} for ${validJWT?.username}`)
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
