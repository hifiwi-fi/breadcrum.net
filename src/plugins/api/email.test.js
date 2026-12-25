import assert from 'node:assert/strict'
import { test } from 'node:test'
import Fastify from 'fastify'
import fp from 'fastify-plugin'
import envPlugin from '#plugins/shared/env.js'
import emailPlugin from './email.js'
import { loadConfig } from '#config/config.js'

const stubPg = fp(async fastify => {
  fastify.decorate('pg', /** @type {typeof fastify.pg} */ ({}))
}, { name: 'pg' })

test('email plugin refuses to start in production without SMTP transport', async t => {
  const config = loadConfig('api', {
    dotEnvPath: false,
    processEnv: {
      ENV: 'production',
      COOKIE_SECRET: 'test-cookie',
      JWT_SECRET: 'test-jwt',
      DATABASE_URL: 'postgres://app@localhost/breadcrum',
      MAINTENANCE_DATABASE_URL: 'postgres://maintenance@localhost/breadcrum',
      PGBOSS_DATABASE_URL: 'postgres://pgboss@localhost/breadcrum',
      EMAIL_SENDING: 'false',
    },
  })
  const app = Fastify({ logger: false })
  t.after(() => app.close())
  await app.register(envPlugin, { role: 'api', config })
  await app.register(stubPg)
  await assert.rejects(
    async () => {
      await app.register(emailPlugin)
      await app.ready()
    },
    /SMTP transport must be configured in production/
  )
})

test('email plugin logs without message text for sensitive emails in development', async t => {
  /** @type {Array<Record<string, unknown>>} */
  const warnings = []
  const config = loadConfig('api', {
    dotEnvPath: false,
    processEnv: {
      ENV: 'development',
      COOKIE_SECRET: 'test-cookie',
      JWT_SECRET: 'test-jwt',
      EMAIL_SENDING: 'false',
    },
  })
  const app = Fastify({ logger: false })
  app.log.warn = /** @type {typeof app.log.warn} */ (/** @param {Record<string, unknown>} obj */ (obj) => {
    warnings.push(obj)
  })
  t.after(() => app.close())
  await app.register(envPlugin, { role: 'api', config })
  await app.register(stubPg)
  await app.register(emailPlugin)
  await app.ready()

  await app.sendEmail({
    toEmail: 'user@example.test',
    subject: 'Reset password',
    text: 'secret-token-value',
    sensitive: true,
  })
  const entry = warnings.find(w => w['subject'] === 'Reset password')
  assert.ok(entry)
  assert.equal('text' in entry, false)
})
