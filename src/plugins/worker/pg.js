import fp from 'fastify-plugin'
import { createPgPool } from '#lib/pg-pool.js'

/**
 * @import { FastifyPluginAsync } from 'fastify'
 * @import { AppOptions } from '#config/options.js'
 */

export { workerPgEnvSchema } from './pg.env-schema.js'

/**
 * Register the worker tenant PostgreSQL pool (`fastify.workerPg`).
 * Only loaded for `worker` and `all` roles.
 *
 * @type {FastifyPluginAsync<AppOptions>}
 */
const workerPgPlugin = async fastify => {
  const db = createPgPool(fastify, {
    connectionString: fastify.config.WORKER_DATABASE_URL,
    connectionTimeoutMillis: fastify.config.PG_CONNECTION_TIMEOUT_MS,
    keepAliveInitialDelayMillis: fastify.config.PG_KEEP_ALIVE_INITIAL_DELAY_MS,
  })
  fastify.decorate('workerPg', db)
}

export default fp(workerPgPlugin, {
  name: 'worker-pg',
  dependencies: ['env'],
})
