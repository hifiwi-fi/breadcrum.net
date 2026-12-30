import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { get } from 'node:http'
import { test } from 'node:test'
import { gunzipSync } from 'node:zlib'
import Fastify from 'fastify'
import SQL from '@nearform/sql'
import { createApp } from '#test/helper.js'
import { integrationFixture } from '#test/integration-fixture.js'
import { loadConfig } from '#config/config.js'

/**
 * @import { IncomingMessage } from 'node:http'
 * @import { TestContext } from 'node:test'
 * @import { QueryResult } from 'pg'
 * @import { ExportV1 } from '#resources/export/schemas/export-v1.schema.js'
 * @import { ExportMeta } from './routes.js'
 */

test('data export', { timeout: 60000 }, async t => {
  const fixture = await integrationFixture(t)
  await t.test('streams an owner-scoped snapshot and supports disabled accounts', t => verifyExport(t, fixture))
  await t.test('bounds database use and releases the lease when a database connection fails', t => verifyDownloadCapacity(t, fixture))
  await fixture.assertDisconnected()
})

/** @param {TestContext} t @param {Awaited<ReturnType<typeof integrationFixture>>} fixture */
async function buildExportApp (t, fixture) {
  const config = loadConfig('api', {
    dotEnvPath: false,
    processEnv: {},
    envData: {
      DATABASE_URL: fixture.databaseUrl,
      REDIS_CACHE_URL: fixture.redisUrl,
      JWT_SECRET: 'export-test-jwt-secret',
      COOKIE_SECRET: 'export-test-cookie-secret',
      SWAGGER: false,
      RATE_LIMITING: true,
      METRICS: 0,
    },
  })
  const app = await createApp({ role: 'api', config, serverOptions: { logger: false } })
  t.after(() => app.close())
  return app
}

/** @param {TestContext} t @param {Awaited<ReturnType<typeof integrationFixture>>} fixture */
async function verifyExport (t, fixture) {
  const app = await buildExportApp(t, fixture)
  const owner = randomUUID()
  const other = randomUUID()
  const empty = randomUUID()
  const feed = randomUUID()
  const emptyFeed = randomUUID()
  const otherFeed = randomUUID()
  const bookmark = randomUUID()
  const sensitive = randomUUID()
  const otherBookmark = randomUUID()
  const alpha = randomUUID()
  const beta = randomUUID()
  const privateTag = randomUUID()
  const otherTag = randomUUID()
  const jti = randomUUID()
  const emptyJti = randomUUID()

  // The disposable database owns all fixtures, including deliberately cross-linked rows.
  await app.pg.query(SQL`insert into users (id, username, email, password, disabled) values
    (${owner}, 'owner', 'owner@example.com', 'password-sentinel', true),
    (${other}, 'other', 'other@example.com', 'password-sentinel', false),
    (${empty}, 'empty', 'empty@example.com', 'password-sentinel', false)`)
  await app.pg.query(SQL`insert into auth_tokens (jti, owner_id, source) values (${jti}, ${owner}, 'api'), (${emptyJti}, ${empty}, 'api')`)
  await app.pg.query(SQL`insert into podcast_feeds (id, owner_id, token) values
    (${feed}, ${owner}, 'feed-token-sentinel'), (${emptyFeed}, ${owner}, 'empty-feed-token'), (${otherFeed}, ${other}, 'other-feed-token')`)
  await app.pg.query(SQL`update users set default_podcast_feed_id = ${feed} where id = ${owner}`)
  await app.pg.query(SQL`insert into bookmarks (id, owner_id, url, original_url, error, sensitive) values
    (${bookmark}, ${owner}, 'https://example.com/public', 'https://example.com/original', 'bookmark error', false),
    (${sensitive}, ${owner}, 'https://example.com/sensitive', null, null, true),
    (${otherBookmark}, ${other}, 'https://example.com/other', null, null, false)`)
  await app.pg.query(SQL`insert into tags (id, owner_id, name) values
    (${alpha}, ${owner}, 'alpha'), (${beta}, ${owner}, 'Beta'), (${privateTag}, ${owner}, 'private'), (${otherTag}, ${other}, 'other-tag')`)
  await app.pg.query(SQL`insert into bookmarks_tags (bookmark_id, tag_id) values
    (${bookmark}, ${beta}), (${bookmark}, ${alpha}), (${bookmark}, ${otherTag}), (${sensitive}, ${privateTag})`)
  await app.pg.query(SQL`insert into archives (owner_id, bookmark_id, url, extraction_method, length, html_content, text_content) values
    (${owner}, ${bookmark}, 'https://example.com/public', 'client', 8, '<p>café</p>', 'café'),
    (${owner}, ${sensitive}, 'https://example.com/sensitive', 'server', null, 'sensitive archive', null),
    (${other}, ${bookmark}, 'https://example.com/other', 'server', null, 'other archive', null)`)
  const oembed = { kind: 'template', title: 'Stored embed' }
  await app.pg.query(SQL`insert into episodes (owner_id, bookmark_id, podcast_feed_id, type, medium, size_in_bytes, duration_in_seconds, oembed) values
    (${owner}, ${bookmark}, ${feed}, 'redirect', 'audio', 9223372036854775807, 20, ${JSON.stringify(oembed)}::jsonb),
    (${owner}, ${sensitive}, ${feed}, 'redirect', 'audio', null, null, null),
    (${owner}, ${bookmark}, ${otherFeed}, 'redirect', 'audio', null, null, null),
    (${other}, ${otherBookmark}, ${otherFeed}, 'redirect', 'audio', null, null, null)`)

  const auth = { authorization: `Bearer ${app.jwt.sign({ id: owner, username: 'owner', jti })}` }
  const emptyAuth = { authorization: `Bearer ${app.jwt.sign({ id: empty, username: 'empty', jti: emptyJti })}` }
  for (const path of ['/api/export', '/api/export/meta']) {
    const response = await app.inject(path)
    assert.equal(response.statusCode, 401, response.payload)
    assert.equal(response.headers['cache-control'], 'private, no-store')
    assert.equal(response.headers['x-content-type-options'], 'nosniff')
  }
  const schema = await app.inject('/api/export/schemas/v1.json')
  assert.equal(schema.statusCode, 200)
  assert.match(String(schema.headers['content-type']), /^application\/schema\+json/)
  assert.match(String(schema.headers['cache-control']), /^public/)
  const validator = Fastify({ ajv: { customOptions: { removeAdditional: false, coerceTypes: false } } })
  t.after(() => validator.close())
  validator.post('/', { schema: { body: schema.json() } }, (_request, reply) => reply.code(204).send())
  const cache = app.redis['cache']
  assert.ok(cache)
  const leaseKey = `breadcrum:export:active:${owner}`
  const waitForRelease = () => t.waitFor(async () => assert.equal(await cache.exists(leaseKey), 0), { timeout: 2000, interval: 20 })

  const full = await app.inject({ url: '/api/export', headers: { ...auth, 'accept-encoding': 'gzip' } })
  assert.equal(full.statusCode, 200, full.payload)
  assert.equal(full.headers['content-encoding'], 'gzip')
  assert.equal(full.headers['cache-control'], 'private, no-store')
  assert.match(String(full.headers['content-disposition']), /^attachment; filename="breadcrum-export-\d{4}-\d{2}-\d{2}\.json"$/)
  const json = gunzipSync(full.rawPayload).toString()
  /** @param {string} payload */
  const validate = (payload) => validator.inject({ method: 'POST', url: '/', headers: { 'content-type': 'application/json' }, payload })
  const validated = await validate(json)
  assert.equal(validated.statusCode, 204, validated.payload)
  const data = /** @type {ExportV1} */ (JSON.parse(json))
  assert.equal(new URL(data.$schema).pathname, '/api/export/schemas/v1.json')
  assert.equal(data.account.id, owner)
  assert.equal(data.account.default_podcast_feed_id, feed)
  assert.deepEqual(data.counts, { tags: 3, podcast_feeds: 2, bookmarks: 2, archives: 2, episodes: 2 })
  assert.deepEqual(data.podcast_feeds.map(row => [row.id, row.default_feed]).sort(), [[feed, true], [emptyFeed, false]].sort())
  assert.ok(data.podcast_feeds.every(row => row.title === null && row.description === null))
  const included = data.bookmarks.find(row => row.id === bookmark)
  assert.deepEqual(included?.tags, ['alpha', 'Beta'])
  assert.equal(included.original_url, 'https://example.com/original')
  assert.equal(included.error, 'Processing failed')
  assert.equal(data.archives.find(row => row.bookmark_id === bookmark)?.html_content, '<p>café</p>')
  const episode = data.episodes.find(row => row.bookmark_id === bookmark)
  assert.equal(episode?.size_in_bytes, '9223372036854775807')
  assert.equal(episode.duration_in_seconds, 20)
  assert.deepEqual(episode.oembed, oembed)
  assert.doesNotMatch(json, /password-sentinel|feed-token-sentinel|other-tag|other archive|auth_tokens|disabled|bookmark error/)
  await waitForRelease()

  const meta = await app.inject({ url: '/api/export/meta?include_sensitive=false', headers: auth })
  assert.equal(meta.statusCode, 200, meta.payload)
  /** @type {ExportMeta} */
  const info = meta.json()
  assert.equal(info.archive_content_bytes, Buffer.byteLength('<p>café</p>café'))
  assert.deepEqual(info.formats.map(format => format.id), ['json'])

  const partial = await app.inject({ url: '/api/export?include_sensitive=false&include_archive_content=false&pretty=true', headers: auth })
  assert.equal(partial.statusCode, 200, partial.payload)
  assert.match(partial.payload, /\n {4}\{/)
  const redacted = partial.json()
  assert.equal((await validate(partial.payload)).statusCode, 204)
  assert.equal((await validate(JSON.stringify({ ...redacted, archives: data.archives }))).statusCode, 400)
  assert.equal((await validate(JSON.stringify({ ...data, archives: redacted.archives }))).statusCode, 400)
  assert.deepEqual(redacted.counts, info.counts)
  assert.deepEqual(redacted.counts, { tags: 2, podcast_feeds: 2, bookmarks: 1, archives: 1, episodes: 1 })
  assert.equal(redacted.archives[0].length, 8)
  assert.doesNotMatch(partial.payload, /html_content|sensitive archive|example\.com\/sensitive|"name": "private"/)
  await waitForRelease()
  for (const url of [
    '/api/export?format=unknown',
    '/api/export?include_senstive=false',
    '/api/export?include_archive_contnt=false',
    '/api/export/meta?include_senstive=false',
  ]) {
    const invalid = await app.inject({ url, headers: auth })
    assert.equal(invalid.statusCode, 400, invalid.payload)
    assert.equal(invalid.headers['content-disposition'], undefined)
  }

  await cache.set(leaseKey, 'active', 'PX', 10000)
  assert.equal((await app.inject({ url: '/api/export', headers: auth })).statusCode, 409)
  assert.equal(await cache.get(leaseKey), 'active')
  const emptyResponse = await app.inject({ url: '/api/export?pretty=true', headers: emptyAuth })
  assert.equal(emptyResponse.statusCode, 200, emptyResponse.payload)
  const emptyData = emptyResponse.json()
  assert.equal(emptyData.account.id, empty)
  assert.deepEqual(emptyData.counts, { tags: 0, podcast_feeds: 0, bookmarks: 0, archives: 0, episodes: 0 })
  assert.deepEqual(emptyData.bookmarks, [])
  await cache.del(leaseKey)
  for (let i = 0; i < 2; i++) {
    assert.equal((await app.inject({ url: '/api/export', headers: auth })).statusCode, 200)
    await waitForRelease()
  }
  assert.equal((await app.inject({ url: '/api/export', headers: auth })).statusCode, 429)

  const largeBookmark = randomUUID()
  await app.pg.query(SQL`insert into bookmarks (id, owner_id, url) values (${largeBookmark}, ${empty}, 'https://example.com/large')`)
  await app.pg.query(SQL`insert into archives (owner_id, bookmark_id, url, extraction_method, html_content)
    values (${empty}, ${largeBookmark}, 'https://example.com/large', 'server', repeat('a', 10000000))`)
  const address = await app.listen({ host: '127.0.0.1', port: 0 })
  await new Promise((resolve, reject) => {
    get(`${address}/api/export`, { headers: emptyAuth, signal: t.signal }, response => {
      response.once('error', reject)
      response.once('data', chunk => {
        response.destroy()
        resolve({ status: response.statusCode, firstChunk: chunk.toString() })
      })
    }).once('error', reject)
  }).then(({ status, firstChunk }) => {
    assert.equal(status, 200)
    assert.match(firstChunk, /^\{"\$schema":/)
  })
  await t.waitFor(async () => assert.equal(await cache.exists(`breadcrum:export:active:${empty}`), 0), { timeout: 3000, interval: 20 })
  const retry = await app.inject({ url: '/api/export?include_archive_content=false', headers: emptyAuth })
  assert.equal(retry.statusCode, 200, retry.payload)
  assert.equal(retry.json().counts.archives, 1)
}

/** @param {TestContext} t @param {Awaited<ReturnType<typeof integrationFixture>>} fixture */
async function verifyDownloadCapacity (t, fixture) {
  const app = await buildExportApp(t, fixture)
  /** @param {string} username */
  async function createUser (username) {
    const id = randomUUID()
    const jti = randomUUID()
    await app.pg.query(SQL`insert into users (id, username, email, password) values
      (${id}, ${username}, ${username + '@example.com'}, 'not-a-login-password')`)
    await app.pg.query(SQL`insert into auth_tokens (jti, owner_id, source) values (${jti}, ${id}, 'api')`)
    return { id, headers: { authorization: `Bearer ${app.jwt.sign({ id, username, jti })}` } }
  }
  const [first, second, third] = await Promise.all(['export-first', 'export-second', 'export-third'].map(createUser))
  assert.ok(first && second && third)
  const cache = app.redis['cache']
  assert.ok(cache)
  const blocker = await app.pg.connect()
  try {
    await blocker.query('begin')
    await blocker.query('lock table tags in access exclusive mode')
    /** @param {number} count */
    const waitForSnapshots = (count) => t.waitFor(async () => {
      /** @type {QueryResult<{ pid: number }>} */
      const { rows } = await app.pg.query(`select pid from pg_stat_activity
        where datname = current_database() and wait_event_type = 'Lock' and query like '%archive_stats%'`)
      assert.equal(rows.length, count)
      return rows.map(row => row.pid)
    }, { timeout: 3000, interval: 25 })

    const disconnected = app.inject({ url: '/api/export', headers: first.headers })
    const [firstPid] = await waitForSnapshots(1)
    assert.ok(firstPid)
    const snapshot = app.inject({ url: '/api/export', headers: second.headers })
    await waitForSnapshots(2)
    const busy = await app.inject({ url: '/api/export', headers: third.headers })
    assert.equal(busy.statusCode, 503, busy.payload)
    assert.ok(busy.headers['retry-after'])
    assert.equal((await app.inject({ url: '/api/user', headers: third.headers })).statusCode, 200)

    /** @type {QueryResult<{ terminated: boolean }>} */
    const { rows } = await app.pg.query(SQL`select pg_terminate_backend(${firstPid}) as terminated`)
    assert.equal(rows[0]?.terminated, true)
    assert.equal((await disconnected).statusCode, 500)
    assert.equal(await cache.exists(`breadcrum:export:active:${first.id}`), 0)

    // This insert commits after the second export took its snapshot but before its reads finish.
    await blocker.query(SQL`insert into bookmarks (owner_id, url) values (${second.id}, 'https://example.com/new')`)
    await blocker.query('commit')
    const previous = await snapshot
    assert.equal(previous.statusCode, 200, previous.payload)
    assert.deepEqual(previous.json().bookmarks, [])
    assert.equal(previous.json().counts.bookmarks, 0)
    await t.waitFor(async () => assert.equal(await cache.exists(`breadcrum:export:active:${second.id}`), 0), { timeout: 2000, interval: 25 })
    const next = await app.inject({ url: '/api/export', headers: second.headers })
    assert.equal(next.statusCode, 200, next.payload)
    assert.equal(next.json().counts.bookmarks, 1)
  } finally {
    await blocker.query('rollback')
    blocker.release()
  }

  // A cursor can be idle while a slow receiver backpressures the stream. At that point
  // there is no in-flight query to handle a PostgreSQL connection failure.
  const largeBookmark = randomUUID()
  await app.pg.query(SQL`insert into bookmarks (id, owner_id, url) values (${largeBookmark}, ${third.id}, 'https://example.com/slow')`)
  await app.pg.query(SQL`insert into archives (owner_id, bookmark_id, url, extraction_method, html_content)
    select ${third.id}, ${largeBookmark}, 'https://example.com/slow', 'server', repeat('x', 8000000) from generate_series(1, 3)`)
  const address = await app.listen({ host: '127.0.0.1', port: 0 })
  /** @type {Promise<IncomingMessage>} */
  const slowResponse = new Promise((resolve, reject) => {
    get(`${address}/api/export`, { headers: third.headers, signal: t.signal }, response => {
      response.pause()
      resolve(response)
    }).once('error', reject)
  })
  const response = await slowResponse
  const closed = new Promise(resolve => response.once('close', resolve))
  response.on('error', () => {}) // A deliberately truncated response can emit ECONNRESET.
  try {
    assert.equal(response.statusCode, 200)
    const cursorPid = await t.waitFor(async () => {
      /** @type {QueryResult<{ pid: number }>} */
      const { rows } = await app.pg.query(`select pid from pg_stat_activity
        where datname = current_database() and state = 'idle in transaction' and query = 'fetch forward 1 from export_rows'`)
      assert.ok(rows[0])
      return rows[0].pid
    }, { timeout: 4000, interval: 25 })
    assert.equal(await cache.exists(`breadcrum:export:active:${third.id}`), 1)
    await app.pg.query(SQL`select pg_terminate_backend(${cursorPid})`)
    response.resume()
    await closed
    assert.equal(response.complete, false)
    await t.waitFor(async () => assert.equal(await cache.exists(`breadcrum:export:active:${third.id}`), 0), { timeout: 3000, interval: 25 })
    assert.equal((await app.inject({ url: '/api/export?include_archive_content=false', headers: third.headers })).statusCode, 200)
  } finally {
    response.destroy()
  }

  const thirdLease = `breadcrum:export:active:${third.id}`
  await t.waitFor(async () => assert.equal(await cache.exists(thirdLease), 0), { timeout: 2000, interval: 25 })
  const pending = Promise.withResolvers()
  const lateResult = Promise.withResolvers()
  const originalSet = cache.set
  const originalTimeout = AbortSignal.timeout
  const timeoutMock = t.mock.method(AbortSignal, 'timeout', (/** @type {number} */ ms) => originalTimeout(ms === 120_000 ? 250 : ms))
  const redisMock = t.mock.method(cache, 'set', async (/** @type {unknown[]} */ ...args) => {
    await pending.promise
    const result = await Reflect.apply(originalSet, cache, args)
    lateResult.resolve(result)
    return result
  })
  try {
    // The response must time out without waiting for Redis to finish acquiring the lease.
    const timedOut = await app.inject({ url: '/api/export', headers: third.headers })
    assert.equal(timedOut.statusCode, 504, timedOut.payload)
    assert.equal(timedOut.headers['content-disposition'], undefined)
  } finally {
    timeoutMock.mock.restore()
    redisMock.mock.restore()
    pending.resolve(undefined)
  }
  assert.equal(await lateResult.promise, 'OK')
  await t.waitFor(async () => assert.equal(await cache.exists(thirdLease), 0), { timeout: 2000, interval: 25 })
  assert.equal((await app.inject({ url: '/api/export?include_archive_content=false', headers: third.headers })).statusCode, 200)
}
