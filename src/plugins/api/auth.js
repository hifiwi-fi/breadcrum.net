/** @import { QueryResult } from 'pg' */
import { tenantDb } from '#lib/tenant-db.js'
import fp from 'fastify-plugin'
import SQL from '@nearform/sql'

/**
 * @import { FastifyRequest } from 'fastify'
 */

export { authEnvSchema } from './auth.env-schema.js'

/**
 * This plugins adds fastify-auth
 *
 * @see https://github.com/fastify/fastify-auth
 */
export default fp(async function (fastify, _) {
  fastify.register(import('@fastify/auth'))
  fastify.decorate('verifyAdmin',
    /**
     * @param  {FastifyRequest} request
     * @return {Promise<Void>}
     */
    async function verifyAdmin (request) {
    // TODO: is this the right file for this?
      // Support both JWT authentication (request.user.id) and basicAuth (request.feedTokenUser.userId)
      // feedTokenUser is set by @fastify/basic-auth validation in feed route autohooks
      const userId = request.user?.id
      if (!userId) throw new Error('verifyAdmin Error: No id found on request user object')
      const adminQuery = SQL`
    select u.admin
    from users u
    where u.id = ${userId}
    fetch first 1 rows only;
  `

      /** @type {QueryResult<{admin: boolean}>} */
      const results = await tenantDb(fastify.pg, userId).query(adminQuery)
      const user = results.rows.pop()
      if (!user) throw new Error('verifyAdmin Error: userId not found')
      if (!user.admin) throw new Error('verifyAdmin Error: userId does not have administrative access')
    // Congrats you are an admin
    })

  fastify.decorate('notDisabled',
    /**
     * @param  {FastifyRequest} request
     * @return {Promise<Void>}
     */
    async function notDisabled (request) {
    // TODO: is this the right file for this?
      // Support both JWT authentication (request.user.id) and basicAuth (request.feedTokenUser.userId)
      // feedTokenUser is set by @fastify/basic-auth validation in feed route autohooks
      const userId = request.feedTokenUser?.userId ?? request.user?.id
      if (!userId) throw new Error('notDisabled Error: No id found on request user object')
      const disabledQuery = SQL`
      select u.disabled
      from users u
      where u.id = ${userId}
      fetch first 1 rows only;
    `

      /** @type {QueryResult<{disabled: boolean}>} */
      const results = await tenantDb(fastify.pg, userId).query(disabledQuery)
      const user = results.rows.pop()
      if (!user) throw new Error('notDisabled Error: userId not found')
      if (user.disabled) throw new Error('notDisabled Error: userId is disabled')
    // Congrats you are not disabled
    })
}, {
  name: 'auth',
  dependencies: ['env', 'jwt', 'pg'],
})
