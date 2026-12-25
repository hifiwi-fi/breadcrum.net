import fp from 'fastify-plugin'

/**
 * @import { FastifyPluginAsync } from 'fastify'
 * @import { AppOptions } from '#config/options.js'
 * @import { PgClient } from '#resources/types/pg-client.js'
 */

/**
 * @typedef {PgClient} PgClientAlias
 */

export { pgEnvSchema } from './pg.env-schema.js'

/**
 * This plugins adds a postgres connection
 *
 * @see https://github.com/fastify/fastify-postgres
 * @type {FastifyPluginAsync<AppOptions>}
 */
const pgPlugin = async (fastify, { role }) => {
  const { DATABASE_URL, WORKER_DATABASE_URL } = fastify.config
  const connectionString = role === 'worker' ? WORKER_DATABASE_URL ?? DATABASE_URL : DATABASE_URL
  fastify.register(import('@fastify/postgres'), {
    connectionString,
    connectionTimeoutMillis: fastify.config.PG_CONNECTION_TIMEOUT_MS,
    // pg default: false; detect stale app-to-PgBouncer sockets
    keepAlive: true,
    keepAliveInitialDelayMillis: fastify.config.PG_KEEP_ALIVE_INITIAL_DELAY_MS,
    pipeline: true,
  })
}

export default fp(pgPlugin, {
  name: 'pg',
  dependencies: ['env'],
})
