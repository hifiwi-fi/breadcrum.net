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
 * @import { TestContext } from 'node:test'
 * @import { ExportV1 } from '#resources/export/schemas/export-v1.schema.js'
 * @import { ExportMeta } from './routes.js'
 */

test('data export', { timeout: 60000 }, async t => {
  const fixture = await integrationFixture(t)
  await t.test('streams an owner-scoped snapshot and supports disabled accounts', t => verifyExport(t, fixture))
  await fixture.assertDisconnected()
})

/** @param {TestContext} t @param {Awaited<ReturnType<typeof integrationFixture>>} fixture */
async function verifyExport (t, fixture) {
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
  const validated = await validator.inject({ method: 'POST', url: '/', headers: { 'content-type': 'application/json' }, payload: json })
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
  assert.deepEqual(redacted.counts, info.counts)
  assert.deepEqual(redacted.counts, { tags: 2, podcast_feeds: 2, bookmarks: 1, archives: 1, episodes: 1 })
  assert.equal(redacted.archives[0].length, 8)
  assert.doesNotMatch(partial.payload, /html_content|sensitive archive|example\.com\/sensitive|"name": "private"/)
  await waitForRelease()
  assert.equal((await app.inject({ url: '/api/export?format=unknown', headers: auth })).statusCode, 400)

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
