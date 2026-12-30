import fp from 'fastify-plugin'

/**
 * @import { FastifyPluginAsync } from 'fastify'
 * @import { AppOptions } from '#config/options.js'
 */

export { apiPgEnvSchema } from './pg.env-schema.js'

/**
 * Register the API tenant PostgreSQL pool (`fastify.pg`).
 * Only loaded for `api` and `all` roles.
 *
 * @see https://github.com/fastify/fastify-postgres
 * @type {FastifyPluginAsync<AppOptions>}
 */
const apiPgPlugin = async fastify => {
  fastify.register(import('@fastify/postgres'), {
    connectionString: fastify.config.DATABASE_URL,
    connectionTimeoutMillis: fastify.config.PG_CONNECTION_TIMEOUT_MS,
    // pg default: false; detect stale app-to-PgBouncer sockets
    keepAlive: true,
    keepAliveInitialDelayMillis: fastify.config.PG_KEEP_ALIVE_INITIAL_DELAY_MS,
    pipeline: true,
  })
}

export default fp(apiPgPlugin, {
  name: 'pg',
  dependencies: ['env'],
})
