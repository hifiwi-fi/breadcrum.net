import fp from 'fastify-plugin'
import SQL from '@nearform/sql'
import { apiKeyPrefix, hashToken, isApiKey } from '#lib/auth-tokens.js'

/**
 * @import { FastifyRequest, FastifyBaseLogger } from 'fastify'
 * @import { QueryResult } from 'pg'
 * @import { AuthTokenSource as AuthTokenSourceType } from '#routes/api/user/auth-tokens/schemas/auth-token-base.js'
 */

export { jwtEnvSchema } from './jwt.env-schema.js'

/**
 * @typedef {object} JwtUser
 * @property {string} username - The username
 * @property {string} id - The UUID user id
 * @property {string | null} [note] - Optional note for the auth token
 * @property {boolean} [protect] - Optional protect status for the auth token
 */

/**
 * @typedef {JwtUser & { jti: string }} JwtUserWithTokenId
 * @property {string} jti - The ID of the JWT auth token
 */

/**
 * @typedef {AuthTokenSourceType} AuthTokenSource
 */

/**
 * This plugins adds jwt token support
 *
 * @see https://github.com/fastify/fastify-jwt
 */
export default fp(async function (fastify, _) {
  const secret = fastify.config.JWT_SECRET
  if (secret === undefined) throw new Error('JWT_SECRET is required for API authentication')
  /**
   * @param {FastifyRequest} request
   * @param {{jti: string, owner_id: string, needs_update: boolean}} token
   */
  async function recordTokenUse (request, token) {
    if (!token.needs_update) return
    const userAgent = request.headers['user-agent']
    const ip = request.ips?.at(-1) ?? request.ip

    await fastify.pg.query(SQL`
      update auth_tokens
      set last_seen = now(), user_agent = ${userAgent || null}, ip = ${ip || null}::inet
      where jti = ${token.jti}
        and owner_id = ${token.owner_id}
        and last_seen < now() - interval '24 hours'
    `).catch(err => {
      request.log.error({ err, jti: token.jti }, 'Failed to update auth token last_seen')
    })
  }

  fastify.register(import('@fastify/jwt'), {
    secret,
    cookie: {
      cookieName: fastify.config.COOKIE_NAME,
      signed: true,
    },
    trusted: async (request, decodedToken) => {
      /** @type {QueryResult<{jti: string, owner_id: string, needs_update: boolean}>} */
      const results = await fastify.pg.query(SQL`
        select jti, owner_id, last_seen < now() - interval '24 hours' as needs_update
        from auth_tokens
        where jti = ${decodedToken['jti']}
          and owner_id = ${decodedToken['id']}
          and token_hash is null
      `)
      const token = results.rows[0]
      if (!token) return false
      await recordTokenUse(request, token)
      return true
    },
  })

  /** @param {string} token */
  async function findApiKey (token) {
    /** @type {QueryResult<{jti: string, owner_id: string, username: string, needs_update: boolean}>} */
    const results = await fastify.pg.query(SQL`
      select t.jti, t.owner_id, u.username,
        t.last_seen < now() - interval '24 hours' as needs_update
      from auth_tokens t
      join users u on u.id = t.owner_id
      where t.token_hash = ${hashToken(token)} and t.source = 'api'
    `)
    return results.rows[0]
  }

  fastify.decorate('verifyJWT',
    /**
     * verifyJWT used in fastify-auth to verify jwt tokens
     * @param  {FastifyRequest} request
     * @return {Promise<void>}         [description]
     */
    async function (request) {
      fastify.otel.jwtVerifyCounter.add(1)
      try {
        const bearer = /^bearer ([^ ]+)$/i.exec(request.headers.authorization ?? '')?.[1]
        if (bearer?.startsWith(apiKeyPrefix)) {
          const token = isApiKey(bearer) ? await findApiKey(bearer) : undefined
          if (!token) {
            const err = /** @type {Error & { statusCode?: number }} */ (new Error('Invalid API key'))
            err.statusCode = 401
            throw err
          }
          request.user = { id: token.owner_id, username: token.username, jti: token.jti }
          await recordTokenUse(request, token)
        } else {
          await request.jwtVerify()
        }
        const requestLogger = /** @type {FastifyBaseLogger & {setBindings?: (bindings: Record<string, unknown>) => void}} */ (request.log)
        requestLogger.setBindings?.({
          userId: request.user.id,
          username: request.user.username,
        })
      } catch (err) {
        // reply.deleteJWTCookie()
        fastify.otel.jwtVerifyFailCounter.add(1)
        throw err
      }
    }
  )

  fastify.decorateReply('createJWTToken',
    /**
     * Creates a JWT token for the given user.
     *
     * @async
     * @param {JwtUser} user - The user object containing the username and id.
     * @param {AuthTokenSource} source - What source we should mark the API token as.
     * @returns {Promise<string>} The generated JWT token.
     * @throws {Error} If no jti is returned when creating an auth token.
     */
    async function (user, source) {
      const userAgent = this.request.headers['user-agent']
      const ip = Array.isArray(this.request.ips) ? [...this.request.ips].pop() : this.request.ip

      const query = SQL`
        insert into auth_tokens (owner_id, user_agent, ip, note, protect, source) values (
          ${user.id},
          ${userAgent || null},
          ${ip || null}::inet,
          ${user.note || null},
          ${user.protect || false},
          ${source}
        )
        returning jti;`

      const results = await fastify.pg.query(query)
      const jti = results.rows[0].jti
      if (!jti) throw new Error('No jti returned when creating an auth token')

      /** @type {JwtUserWithTokenId} */
      const tokenBody = {
        id: user.id,
        username: user.username,
        jti,
      }
      const token = await this.jwtSign(tokenBody)

      fastify.otel.jwtCreatedCounter.add(1)

      return token
    })

  fastify.decorateReply('setJWTCookie',
  /**
   * Sets a JWT cookie from the given token.
   *
   * @param {string} token - The JWT token to set as a cookie.
   */
    function (token) {
      this.setCookie(
        fastify.config.COOKIE_NAME,
        token,
        {
          expires: new Date(new Date().setFullYear(new Date().getFullYear() + 1)),
          path: '/',
          secure: fastify.config.ENV !== 'development',
          sameSite: fastify.config.ENV !== 'development',
          httpOnly: true,
          signed: true,
        }
      )
    })

  fastify.decorateReply('deleteJWTCookie',
    /**
     * Clears the JWT cookie.
     */
    function () {
      this.clearCookie(
        fastify.config.COOKIE_NAME,
        {
          path: '/',
        }
      )
    })
}, {
  name: 'jwt',
  dependencies: ['env', 'cookie', 'pg', 'otel-metrics'],
})
