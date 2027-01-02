import fp from 'fastify-plugin'
import { createPgPool } from '#lib/pg-pool.js'

/**
 * @import { FastifyPluginAsync } from 'fastify'
 * @import { AppOptions } from '#config/options.js'
 */

export { maintenancePgEnvSchema } from './pg-maintenance.env-schema.js'

/**
 * Register the cross-tenant maintenance PostgreSQL pool (`fastify.maintenancePg`).
 *
 * @type {FastifyPluginAsync<AppOptions>}
 */
const maintenancePgPlugin = async fastify => {
  const db = createPgPool(fastify, {
    connectionString: fastify.config.MAINTENANCE_DATABASE_URL,
    connectionTimeoutMillis: fastify.config.PG_CONNECTION_TIMEOUT_MS,
    keepAliveInitialDelayMillis: fastify.config.PG_KEEP_ALIVE_INITIAL_DELAY_MS,
  })
  fastify.decorate('maintenancePg', db)
}

export default fp(maintenancePgPlugin, {
  name: 'maintenance-pg',
  dependencies: ['env'],
})
