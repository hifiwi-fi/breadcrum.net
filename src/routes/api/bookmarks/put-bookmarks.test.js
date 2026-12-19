import { test, suite } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { loadConfig } from '#config/config.js'
import { createApp } from '#test/helper.js'
import { integrationFixture } from '#test/integration-fixture.js'
import { getBookmarkCreateTitle, maxBookmarkTitleLength } from './put-bookmarks.js'

/** @import { QueryResult } from 'pg' */

suite('bookmark create title derivation', () => {
  test('falls back to the URL when the submitted title is empty', () => {
    const url = 'https://example.com/article'

    assert.strictEqual(getBookmarkCreateTitle('', url), url)
  })

  test('truncates long fallback URLs to the database title limit', () => {
    const longUrl = `https://example.com/${'a'.repeat(300)}`
    const title = getBookmarkCreateTitle(undefined, longUrl)

    assert.strictEqual(Array.from(title).length, maxBookmarkTitleLength)
    assert.strictEqual(title, Array.from(longUrl).slice(0, maxBookmarkTitleLength).join(''))
  })

  test('truncates long submitted titles to the database title limit', () => {
    const longTitle = '🍞'.repeat(300)
    const title = getBookmarkCreateTitle(longTitle, 'https://example.com')

    assert.strictEqual(Array.from(title).length, maxBookmarkTitleLength)
    assert.strictEqual(title, '🍞'.repeat(maxBookmarkTitleLength))
  })
})

test('PUT bookmarks creates once and ignores invalid text on existing bookmarks', { timeout: 30000 }, async t => {
  const { databaseUrl, redisUrl } = await integrationFixture(t)
  await t.test('authenticated bookmark requests', async t => {
    const config = loadConfig('api', {
      dotEnvPath: false,
      processEnv: {},
      envData: {
        DATABASE_URL: databaseUrl,
        REDIS_CACHE_URL: redisUrl,
        COOKIE_SECRET: 'bookmarks-integration-cookie-secret',
        JWT_SECRET: 'bookmarks-integration-jwt-secret',
        RATE_LIMITING: false,
        METRICS: 0,
      },
    })
    const app = await createApp({ role: 'api', config, serverOptions: { logger: false } })
    t.after(() => app.close())

    const id = randomUUID()
    const username = 'bookmark_owner'
    await app.pg.query('insert into users (id, username, email, password) values ($1, $2, $3, $4)',
      [id, username, `${username}@example.com`, ''])
    /** @type {QueryResult<{ jti: string }>} */
    const tokens = await app.pg.query("insert into auth_tokens (owner_id, source) values ($1, 'api') returning jti", [id])
    const token = tokens.rows[0]
    assert.ok(token)
    const headers = { authorization: `Bearer ${app.jwt.sign({ id, username, jti: token.jti })}` }
    const countCreation = t.mock.fn()
    app.otel.bookmarkCreatedCounter = { add: countCreation }
    const enqueue = t.mock.method(app.pgboss.queues.resolveBookmarkQ, 'send')
    const endpoint = '/api/bookmarks?exact_url=true'
    const url = 'https://example.com/article'
    const request = /** @type {const} */ ({ method: 'PUT', url: endpoint, headers })
    const payload = { url, title: 'Original title', note: 'Original note', tags: ['original'] }

    const responses = await Promise.all([
      app.inject({ ...request, payload }),
      app.inject({ ...request, payload }),
    ])
    responses.sort((a, b) => b.statusCode - a.statusCode)
    const [created, concurrentDuplicate] = responses
    assert.ok(created && concurrentDuplicate)
    assert.equal(created.statusCode, 201, created.body)
    assert.equal(concurrentDuplicate.statusCode, 200, concurrentDuplicate.body)
    const { data, site_url: siteUrl } = created.json()
    assert.equal(data.note, payload.note)
    assert.deepEqual(data.tags, payload.tags)
    const expectedDuplicate = { status: 'nochange', site_url: siteUrl, data }
    assert.deepEqual(concurrentDuplicate.json(), expectedDuplicate)

    const invalidDuplicate = { ...payload, note: 'ignored\0note', tags: ['ignored'] }
    const duplicate = await app.inject({ ...request, payload: invalidDuplicate })
    assert.equal(duplicate.statusCode, 200, duplicate.body)
    assert.deepEqual(duplicate.json(), expectedDuplicate)

    const redirect = await app.inject({ ...request, url: `${endpoint}&update=true`, payload: invalidDuplicate })
    assert.equal(redirect.statusCode, 308, redirect.body)
    assert.equal(redirect.headers.location, `/api/bookmarks/${data.id}`)
    assert.equal(countCreation.mock.callCount(), 1)
    assert.equal(enqueue.mock.callCount(), 1)
  })
})
