import { withTenant } from '#lib/tenant-db.js'
import SQL from '@nearform/sql'
import { generateApiKey } from '#lib/auth-tokens.js'
import { schemaAuthTokenCreate } from './schemas/schema-auth-token-create.js'
import { schemaAuthTokenCreateResponse } from './schemas/schema-auth-token-create-response.js'
import { getSingleAuthToken } from './_jti/get-single-auth-token-query.js'

/**
 * @import { FastifyPluginAsyncJsonSchemaToTs } from '@fastify/type-provider-json-schema-to-ts'
 * @import { QueryResult } from 'pg'
 * @import { JwtUserWithTokenId } from '#plugins/api/jwt.js'
 * @import { ExtractKnownResponseType } from '#types/fastify-utils.js'
 */

/**
 * @type {FastifyPluginAsyncJsonSchemaToTs<{
 *   SerializerSchemaOptions: {
 *     deserialize: [{ pattern: { type: 'string'; format: 'date-time'; }; output: Date; }]
 *   }
 * }>}
 */
export async function createAuthToken (fastify, _opts) {
  fastify.post(
    '/',
    {
      preHandler: fastify.auth([
        fastify.verifyJWT,
        fastify.notDisabled,
      ], {
        relation: 'and',
      }),
      schema: {
        tags: ['auth-tokens'],
        summary: 'Create a new auth token',
        description: 'Create a new auth token (session) for the authenticated user with optional note and protect status',
        body: schemaAuthTokenCreate,
        response: {
          201: schemaAuthTokenCreateResponse
        },
      },
    },
    async function createAuthTokenHandler (request, reply) {
      const { id: userId, username, jti: currentJti } = request.user
      const { note, protect } = request.body

      reply.header('Cache-Control', 'no-store')

      if (!fastify.config.AUTH_HASHED_TOKEN_ISSUANCE) {
        const token = await reply.createJWTToken({ id: userId, username, note, protect }, 'api')
        /** @type {JwtUserWithTokenId | null} */
        const decoded = fastify.jwt.decode(token)
        if (!decoded) throw new Error('Failed to decode JWT token')
        const authToken = await getSingleAuthToken({ fastify, userId, jti: decoded.jti, currentJti })
        if (!authToken) throw new Error('Failed to retrieve created auth token')
        return reply.code(201).send({ token, auth_token: authToken })
      }

      const key = generateApiKey()
      const userAgent = request.headers['user-agent']
      const ip = request.ips?.at(-1) ?? request.ip
      /** @type {ExtractKnownResponseType<typeof reply.code<201>>['auth_token']} */
      const authToken = await withTenant(fastify.pg, request.user.id, async pg => {
        /** @type {QueryResult<{jti: string}>} */
        const result = await pg.query(SQL`
          insert into auth_tokens (owner_id, user_agent, ip, note, protect, source, token_hash, token_prefix)
          values (${userId}, ${userAgent || null}, ${ip || null}::inet, ${note || null},
            ${protect ?? false}, 'api', ${key.hash}, ${key.prefix})
          returning jti
        `)
        const row = result.rows[0]
        if (!row) throw new Error('Failed to create API key')
        const details = await getSingleAuthToken({ fastify, pg, userId, jti: row.jti, currentJti })
        if (!details) throw new Error('Failed to retrieve created auth token')
        return details
      })
      return reply.code(201).send({ token: key.token, auth_token: authToken })
    }
  )
}
