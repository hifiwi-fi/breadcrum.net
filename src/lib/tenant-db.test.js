/** @import { PoolClient } from 'pg' */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Client } from 'pg'
import { setTimeout as delay } from 'node:timers/promises'
import { withTenant } from '#lib/tenant-db.js'
import { createApp, config } from '#test/helper.js'
import { integrationFixture } from '../test/integration-fixture.js'

test('restricted app, worker, and maintenance logins enforce tenant isolation and least privilege', { timeout: 45000 }, async t => {
  const fixture = await integrationFixture(t)
  const {
    ownerDatabaseUrl,
    databaseUrl,
    workerDatabaseUrl,
    maintenanceDatabaseUrl,
    pgbossDatabaseUrl,
    redisUrl,
  } = fixture
  const owner = new Client({ connectionString: ownerDatabaseUrl })
  await owner.connect()
  try {
    const app = await createApp({
      ...config({
        DATABASE_URL: databaseUrl,
        WORKER_DATABASE_URL: workerDatabaseUrl,
        MAINTENANCE_DATABASE_URL: maintenanceDatabaseUrl,
        PGBOSS_DATABASE_URL: pgbossDatabaseUrl,
        REDIS_CACHE_URL: redisUrl,
        COOKIE_SECRET: 'tenant-db-cookie-secret',
        JWT_SECRET: 'tenant-db-jwt-secret',
        METRICS: 0,
      }),
      role: 'all',
      dotEnvPath: false,
      serverOptions: { logger: false },
    })
    try {
      const alice = await register('alice')
      const bob = await register('bob')
      const signedIn = await app.inject({
        method: 'POST', url: '/api/login', payload: { user: 'alice', password: 'TestingPassword123!' },
      })
      assert.equal(signedIn.statusCode, 201, signedIn.payload)
      const keys = await app.inject({
        method: 'POST', url: '/api/user/auth-tokens', headers: { authorization: `Bearer ${alice.token}` }, payload: {},
      })
      assert.equal(keys.statusCode, 201, keys.payload)
      const key = keys.json().token
      assert.equal((await app.inject({ url: '/api/user', headers: { authorization: `Bearer ${key}` } })).statusCode, 200)

      await owner.query(`
        insert into bookmarks (owner_id, url) values
          ($1, 'https://example.test/alice'), ($2, 'https://example.test/bob')
      `, [alice.id, bob.id])
      await owner.query("insert into passkeys (user_id, credential_id, public_key, algorithm, name) values ($1, 'restricted-passkey', 'public', 'ES256', 'Test')", [alice.id])

      const probe = await app.pg.connect()
      try {
        assert.equal((await probe.query('select id from bookmarks')).rowCount, 0)
        assert.equal((await probe.query('select jti from auth_tokens')).rowCount, 0)
        assert.equal((await probe.query('select id from passkeys')).rowCount, 0)
        assert.equal((await probe.query("select * from breadcrum_auth.passkey('restricted-passkey')")).rowCount, 1)
        await assert.rejects(probe.query('select password from users'), { code: '42501' })
        await assert.rejects(probe.query('select token_hash from auth_tokens'), { code: '42501' })
        await assert.rejects(probe.query('select * from email_blackhole'), { code: '42501' })
        await assert.rejects(probe.query("insert into bookmarks (owner_id, url) values ($1, 'https://example.test/fail')", [alice.id]), { code: '42501' })

        const transaction = {
          /** @template T @param {(client: PoolClient) => Promise<T>} run */
          async transact (run) {
            await probe.query('begin')
            try {
              const value = await run(probe)
              await probe.query('commit')
              return value
            } catch (error) {
              await probe.query('rollback')
              throw error
            }
          },
        }
        await withTenant(transaction, alice.id, async client => {
          assert.deepEqual((await client.query('select owner_id from bookmarks')).rows, [{ owner_id: alice.id }])
          assert.equal((await client.query('update bookmarks set title = $1 where owner_id = $2', ['blocked', bob.id])).rowCount, 0)
          assert.equal((await client.query('delete from bookmarks where owner_id = $1', [bob.id])).rowCount, 0)
          await assert.rejects(client.query('update bookmarks set owner_id = $1', [bob.id]), { code: '42501' })
          // The failed statement leaves this transaction aborted, so throw to roll it back.
          throw new Error('rollback check')
        }).catch(error => assert.match(error.message, /rollback check/))
        assert.equal((await probe.query('select id from bookmarks')).rowCount, 0)
        await withTenant(transaction, bob.id, async client => {
          assert.deepEqual((await client.query('select owner_id from bookmarks')).rows, [{ owner_id: bob.id }])
        })
        assert.equal((await probe.query('select id from bookmarks')).rowCount, 0)
      } finally {
        probe.release()
      }

      // Worker role is also RLS-scoped and cannot read auth tables or email_blackhole.
      assert.equal((await app.workerPg.query('select id from bookmarks')).rowCount, 0)
      await assert.rejects(app.workerPg.query('select jti from auth_tokens'), { code: '42501' })
      await assert.rejects(app.workerPg.query('select * from email_blackhole'), { code: '42501' })
      await withTenant(app.workerPg, alice.id, async client => {
        assert.deepEqual((await client.query('select owner_id from bookmarks')).rows, [{ owner_id: alice.id }])
      })

      // Maintenance pool has explicit cross-tenant visibility and read access to pg-boss diagnostics.
      assert.equal((await app.maintenancePg.query('select id from bookmarks')).rowCount, 2)
      assert.ok((await app.maintenancePg.query('select name from pgboss_v11.queue')).rowCount ?? 0)

      await Promise.all([alice, bob].map(user => withTenant(app.pg, user.id, async client => {
        await delay(20)
        assert.deepEqual((await client.query('select owner_id from bookmarks')).rows, [{ owner_id: user.id }])
      })))

      const feed = await app.inject({ url: '/api/feeds/default-feed/details', headers: { authorization: `Bearer ${alice.token}` } })
      assert.equal(feed.statusCode, 200, feed.payload)
      const defaultFeed = feed.json().data
      assert.ok(defaultFeed.token)
      const feedAuth = Buffer.from(`${alice.id}:${defaultFeed.token}`).toString('base64')
      assert.equal((await app.inject({
        url: `/api/feeds/${defaultFeed.id}?format=json`,
        headers: { authorization: `Basic ${feedAuth}` }
      })).statusCode, 200)

      /** @param {string} username */
      async function register (username) {
        const response = await app.inject({
          method: 'POST',
          url: '/api/register',
          payload: { username, email: `${username}@example.test`, password: 'TestingPassword123!', newsletter_subscription: false },
        })
        assert.equal(response.statusCode, 201, response.payload)
        const { user, token } = response.json()
        return { id: user.id, token }
      }
    } finally {
      await app.close()
    }
  } finally {
    await owner.end()
    await fixture.assertDisconnected()
  }
})
