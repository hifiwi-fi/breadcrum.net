import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Client } from 'pg'
import { config, createApp } from '#test/helper.js'
import { integrationFixture } from '#test/integration-fixture.js'

/** @import { QueryResult } from 'pg' */
/** @import { BookmarkSyncReceipt } from './schemas/bookmark-sync.js' */

test('keyed create and capture replay without resolving short URLs', { timeout: 45000 }, async t => {
  const fixture = await integrationFixture(t)
  await t.test('only fresh writes normalize', async t => {
    const db = new Client({ connectionString: fixture.databaseUrl })
    await db.connect()
    t.after(() => db.end())
    const app = await createApp({
      ...config({
        DATABASE_URL: fixture.databaseUrl,
        REDIS_CACHE_URL: fixture.redisUrl,
        JWT_SECRET: 'test-sync-jwt-key',
        COOKIE_SECRET: 'test-sync-cookie-key',
        METRICS: 0,
      }),
      dotEnvPath: false,
      serverOptions: { logger: false },
    })
    t.after(() => app.close())

    /** @type {QueryResult<{ id: string, username: string }>} */
    const users = await db.query(`
      insert into users (username, email, password)
      values ('receipt-test', 'receipt-test@example.com', 'fixture') returning id, username
    `)
    const user = users.rows[0]
    assert.ok(user)
    const jti = randomUUID()
    await db.query("insert into auth_tokens (jti, owner_id, source) values ($1, $2, 'web')", [jti, user.id])
    const authorization = `Bearer ${app.jwt.sign({ ...user, jti })}`
    const resolve = t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 200 }))

    const create = {
      method: /** @type {const} */ ('PUT'),
      url: '/api/bookmarks?meta=false&episode=false&archive=false',
      headers: { authorization, 'idempotency-key': randomUUID() },
      payload: { url: 'https://t.co/test-create' },
    }
    const created = await app.inject(create)
    assert.equal(created.statusCode, 200, created.body)
    assert.equal(resolve.mock.callCount(), 1)
    /** @type {{ sync: BookmarkSyncReceipt }} */
    const { sync } = created.json()
    assert.equal(sync.outcome, 'created')

    const capture = {
      method: /** @type {const} */ ('PUT'),
      url: `/api/bookmarks/${sync.bookmark_id}`,
      headers: { authorization, 'idempotency-key': randomUUID() },
      payload: { createArchive: { url: 'https://t.co/test-capture' } },
    }
    const captured = await app.inject(capture)
    assert.equal(captured.statusCode, 200, captured.body)
    assert.equal(captured.json().sync.outcome, 'archive_created')
    assert.equal(resolve.mock.callCount(), 2)

    for (const [request, original, conflictingPayload] of /** @type {const} */ ([
      [create, created, { url: 'https://t.co/conflicting-create' }],
      [capture, captured, { createArchive: { url: 'https://t.co/conflicting-capture' } }],
    ])) {
      const replay = await app.inject(request)
      assert.equal(replay.statusCode, 200, replay.body)
      assert.equal(replay.headers['cache-control'], 'private, no-store')
      assert.deepEqual(replay.json(), original.json())
      const conflict = await app.inject({ ...request, payload: conflictingPayload })
      assert.equal(conflict.statusCode, 409, conflict.body)
      assert.equal(resolve.mock.callCount(), 2)
    }
  })
})
