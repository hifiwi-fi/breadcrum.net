import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { Client } from 'pg'
import { setTimeout as delay } from 'node:timers/promises'
import { withTenant } from '#lib/tenant-db.js'
import { createApp, config } from '#test/helper.js'
import { integrationFixture } from '../integration-fixture.js'

test('restricted app login enforces tenant isolation and supports authentication', { timeout: 45000 }, async t => {
  const { databaseUrl, redisUrl } = await integrationFixture(t)
  const owner = new Client({ connectionString: databaseUrl })
  await owner.connect()
  const suffix = randomUUID().replaceAll('-', '')
  const login = `app_test_${suffix}`
  const url = new URL(databaseUrl)
  url.username = login
  url.password = suffix
  try {
    await owner.query(await readFile(new URL('../../scripts/provision-tenant-db-roles.sql', import.meta.url), 'utf8'))
    await owner.query(await readFile(new URL('../../scripts/provision-sharing-db-role.sql', import.meta.url), 'utf8'))
    await owner.query(`create role "${login}" login password '${suffix}' in role breadcrum_app`)

    const app = await createApp({
      ...config({
        DATABASE_URL: url.toString(),
        PGBOSS_DATABASE_URL: databaseUrl,
        REDIS_CACHE_URL: redisUrl,
        COOKIE_SECRET: suffix,
        JWT_SECRET: suffix,
        AUTH_HASHED_TOKEN_ISSUANCE: true,
        METRICS: 0,
      }),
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
          /** @template T @param {(client: import('pg').PoolClient) => Promise<T>} run */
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

      await t.test('shared projections permit reads without granting owner data or writes', () => verifySharing(app, owner, alice, bob))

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
    try {
      await owner.query(`drop role if exists "${login}"`)
    } finally {
      await owner.end()
    }
  }
})

/**
 * @param {import('fastify').FastifyInstance} app
 * @param {Client} owner
 * @param {{id: string, token: string}} alice
 * @param {{id: string, token: string}} bob
 */
async function verifySharing (app, owner, alice, bob) {
  const bookmarkId = randomUUID()
  const archiveId = randomUUID()
  const tagId = randomUUID()
  await owner.query(
    "insert into bookmarks (id, owner_id, url, title, note, sensitive) values ($1, $2, 'https://example.test/share', 'Shared bookmark', 'private note', true)",
    [bookmarkId, alice.id]
  )
  await owner.query(
    "insert into archives (id, owner_id, bookmark_id, url, extraction_method, title, html_content, text_content) values ($1, $2, $3, 'https://example.test/archive', 'server', 'Saved archive', '<p>Archive markup</p>', 'Shared archive text')",
    [archiveId, alice.id, bookmarkId]
  )
  await owner.query("insert into tags (id, owner_id, name) values ($1, $2, 'private tag')", [tagId, alice.id])
  await owner.query('insert into bookmarks_tags (bookmark_id, tag_id) values ($1, $2)', [bookmarkId, tagId])

  const aliceHeaders = { authorization: `Bearer ${alice.token}` }
  const bobHeaders = { authorization: `Bearer ${bob.token}` }
  const detail = `/api/bookmarks/${bookmarkId}`
  const archive = `/api/archives/${archiveId}`
  const bookmarkGrant = `/api/shares/bookmarks/${bookmarkId}`
  const archiveGrant = `/api/shares/archives/${archiveId}`

  assert.equal((await app.inject({ url: detail, headers: bobHeaders })).statusCode, 404)
  assert.equal((await app.inject({
    method: 'PUT', url: bookmarkGrant, headers: bobHeaders, payload: { recipient: 'alice' },
  })).statusCode, 404)

  const grant = await app.inject({
    method: 'PUT', url: bookmarkGrant, headers: aliceHeaders, payload: { recipient: 'bob' },
  })
  assert.equal(grant.statusCode, 200, grant.payload)
  const bookmarkGrantId = grant.json().id

  const shared = await app.inject({ url: detail, headers: bobHeaders })
  assert.equal(shared.statusCode, 200, shared.payload)
  assert.equal(shared.json().is_owner, false)
  assert.equal(shared.json().title, 'Shared bookmark')
  assert.equal(shared.json().note, undefined)
  assert.equal(shared.json().sensitive, false)
  assert.deepEqual(shared.json().tags, [])
  assert.deepEqual(shared.json().archives, [])
  assert.deepEqual(shared.json().episodes, [])
  assert.equal((await app.inject({ url: archive, headers: bobHeaders })).statusCode, 404)
  assert.equal((await app.inject({ method: 'DELETE', url: detail, headers: bobHeaders })).statusCode, 202)
  assert.equal((await app.inject({ url: detail, headers: bobHeaders })).statusCode, 200)
  assert.equal((await app.inject({
    method: 'DELETE', url: `${bookmarkGrant}/${bookmarkGrantId}`, headers: bobHeaders,
  })).statusCode, 404)

  const owned = await app.inject({ url: '/api/bookmarks?sensitive=true', headers: bobHeaders })
  assert.equal(owned.statusCode, 200, owned.payload)
  assert.doesNotMatch(owned.payload, new RegExp(bookmarkId))
  const sharedList = await app.inject({ url: '/api/shares/bookmarks', headers: bobHeaders })
  assert.equal(sharedList.statusCode, 200, sharedList.payload)
  assert.deepEqual(sharedList.json().data.map((/** @type {{id: string}} */ item) => item.id), [bookmarkId])

  const allowedArchive = await app.inject({
    method: 'PUT', url: archiveGrant, headers: aliceHeaders, payload: { recipient: 'bob' },
  })
  assert.equal(allowedArchive.statusCode, 200, allowedArchive.payload)
  const reader = await app.inject({ url: archive, headers: bobHeaders })
  assert.equal(reader.statusCode, 200, reader.payload)
  assert.equal(reader.json().text_content, 'Shared archive text')
  assert.equal(reader.json().html_content, undefined)
  assert.deepEqual(reader.json().bookmark, {})
  assert.equal((await app.inject({
    method: 'DELETE', url: `${archiveGrant}/${allowedArchive.json().id}`, headers: aliceHeaders,
  })).statusCode, 204)
  assert.equal((await app.inject({ url: archive, headers: bobHeaders })).statusCode, 404)

  const updated = await app.inject({
    method: 'PUT',
    url: bookmarkGrant,
    headers: aliceHeaders,
    payload: { recipient: 'bob', include_archives: true, expires_at: new Date(Date.now() + 3600000).toISOString() },
  })
  assert.equal(updated.statusCode, 200, updated.payload)
  assert.equal(updated.json().id, bookmarkGrantId)
  assert.equal((await app.inject({ url: archive, headers: bobHeaders })).statusCode, 200)
  await owner.query("update bookmark_shares set expires_at = now() - interval '1 second' where id = $1", [bookmarkGrantId])
  assert.equal((await app.inject({ url: detail, headers: bobHeaders })).statusCode, 404)
  assert.equal((await app.inject({ url: archive, headers: bobHeaders })).statusCode, 404)
  assert.equal((await app.inject({
    method: 'DELETE', url: `${bookmarkGrant}/${bookmarkGrantId}`, headers: aliceHeaders,
  })).statusCode, 204)

  await withTenant(app.pg, bob.id, async db => {
    assert.equal((await db.query('select id from bookmarks where id = $1', [bookmarkId])).rowCount, 0)
    assert.equal((await db.query('select id from archives where id = $1', [archiveId])).rowCount, 0)
  })
}
