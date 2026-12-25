import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Client } from 'pg'
import { createApp, config } from '#test/helper.js'
import { integrationFixture } from '#test/integration-fixture.js'

test('fresh database sessions bound SQL execution and lock waits by role', async t => {
  const fixture = await integrationFixture(t)

  const workerClient = new Client({ connectionString: fixture.workerDatabaseUrl, ssl: false })
  const apiClient = new Client({ connectionString: fixture.databaseUrl, ssl: false })
  await workerClient.connect()
  await apiClient.connect()
  try {
    const workerSettings = await workerClient.query(`
      select current_setting('statement_timeout') as statement,
        current_setting('lock_timeout') as lock,
        current_setting('idle_in_transaction_session_timeout') as idle
    `)
    assert.deepEqual(workerSettings.rows, [{ statement: '1min', lock: '5s', idle: '30s' }])

    const apiSettings = await apiClient.query(`
      select current_setting('statement_timeout') as statement,
        current_setting('lock_timeout') as lock,
        current_setting('idle_in_transaction_session_timeout') as idle
    `)
    assert.deepEqual(apiSettings.rows, [{ statement: '10s', lock: '2s', idle: '15s' }])

    // Use a shorter value to verify cancellation without a long sleep.
    await apiClient.query("set statement_timeout = '30ms'")
    await assert.rejects(apiClient.query('select pg_sleep(1)'), { code: '57014' })
    await apiClient.query('select 1')
  } finally {
    await workerClient.end()
    await apiClient.end()
  }
})

test('runtime roles only register their own PostgreSQL pool decorator', async t => {
  const fixture = await integrationFixture(t)
  const env = /** @type {const} */ ({
    DATABASE_URL: fixture.databaseUrl,
    WORKER_DATABASE_URL: fixture.workerDatabaseUrl,
    MAINTENANCE_DATABASE_URL: fixture.maintenanceDatabaseUrl,
    PGBOSS_DATABASE_URL: fixture.pgbossDatabaseUrl,
    REDIS_CACHE_URL: fixture.redisUrl,
    COOKIE_SECRET: 'pg-role-cookie-secret',
    JWT_SECRET: 'pg-role-jwt-secret',
    METRICS: 0,
  })

  const apiApp = await createApp({ ...config(env), role: 'api', dotEnvPath: false, serverOptions: { logger: false } })
  try {
    assert.equal(apiApp.hasDecorator('pg'), true)
    assert.equal(apiApp.hasDecorator('workerPg'), false)
    assert.equal(apiApp.hasDecorator('maintenancePg'), true)
  } finally {
    await apiApp.close()
  }

  const workerApp = await createApp({ role: 'worker', envData: env, dotEnvPath: false, serverOptions: { logger: false } })
  try {
    assert.equal(workerApp.hasDecorator('pg'), false)
    assert.equal(workerApp.hasDecorator('workerPg'), true)
    assert.equal(workerApp.hasDecorator('maintenancePg'), true)
  } finally {
    await workerApp.close()
  }

  const allApp = await createApp({ ...config(env), role: 'all', dotEnvPath: false, serverOptions: { logger: false } })
  try {
    assert.equal(allApp.hasDecorator('pg'), true)
    assert.equal(allApp.hasDecorator('workerPg'), true)
    assert.equal(allApp.hasDecorator('maintenancePg'), true)
    assert.notEqual(allApp.pg.pool, allApp.workerPg.pool)
    assert.notEqual(allApp.pg.pool, allApp.maintenancePg.pool)
    assert.notEqual(allApp.workerPg.pool, allApp.maintenancePg.pool)
  } finally {
    await allApp.close()
  }

  await fixture.assertDisconnected()
})
