/**
 * @import { TestContext } from 'node:test'
 * @import { FastifyServerOptions } from 'fastify'
 * @import { RuntimeConfig } from '#config/env-schema.js'
 * @import { AppOptions } from '#config/options.js'
 */
import Fastify from 'fastify'
import fp from 'fastify-plugin'
import { Client } from 'pg'
import App from '../app.js'
import { loadConfig, loadEnvironment } from '#config/config.js'
import { ownerDatabaseUrlFromEnv } from '#lib/dev-db-roles.js'
import { assertRole } from '#config/role.js'
import { createServerOptions } from '#config/fastify-options.js'
import { createShutdown } from '#lib/shutdown.js'

/**
 * Build a ready application without listeners, telemetry, or signal handlers.
 * @param {AppOptions} opts
 */
export async function createApp (opts) {
  assertRole(opts.role)
  const config = opts.config ?? loadConfig(opts.role, opts)
  const fastify = Fastify({
    ...createServerOptions({ serviceName: config.OTEL_SERVICE_NAME, role: opts.role, logLevel: config.FASTIFY_LOG_LEVEL, disableRequestLogging: opts.role === 'worker' }),
    ...opts.serverOptions,
  })
  try {
    const { role: _role, ...appOptions } = opts
    await fastify.register(fp(App), { ...appOptions, config })
    await fastify.ready()
    return fastify
  } catch (err) {
    const cleanup = createShutdown({
      closeApp: async () => { await fastify.close() },
      shutdownTelemetry: async () => {},
      timeoutMs: config.SHUTDOWN_TIMEOUT_MS,
      onTimeout: error => fastify.log.error(error, 'Partial startup cleanup timed out'),
    })
    await cleanup().catch(closeError => fastify.log.error({ err: closeError }, 'Partial startup cleanup failed'))
    throw err
  }
}

/** @param {Partial<RuntimeConfig>} env @returns {AppOptions} */
export function config (env) {
  return {
    role: 'api',
    envData: {
      EMAIL_SENDING: false,
      EMAIL_VALIDATION: false,
      RATE_LIMITING: false,
      TURNSTILE_VALIDATE: false,
      ...env,
    },
  }
}

/**
 * API tests must never consume jobs from the shared test database.
 * @param {TestContext} t
 * @param {Partial<RuntimeConfig>} [env]
 * @param {FastifyServerOptions} [serverOptions]
 */
export async function build (t, env = {}, serverOptions) {
  const app = await createApp({ ...config(env), serverOptions })
  t.after(() => app.close())
  return app
}

/**
 * Connect a test-only owner/migrator client for setting up or asserting fixture rows
 * that restricted RLS application roles are intentionally not allowed to mutate.
 * @param {TestContext} t
 */
export async function openOwnerClient (t) {
  const client = new Client({
    connectionString: ownerDatabaseUrlFromEnv(loadEnvironment()).toString(),
    ssl: false,
    connectionTimeoutMillis: 5000,
  })
  await client.connect()
  t.after(() => client.end())
  return client
}
