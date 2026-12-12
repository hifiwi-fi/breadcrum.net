import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadConfig } from '#config/config.js'
import { createApp } from '#test/helper.js'
import { integrationFixture } from '#test/integration-fixture.js'

/**
 * @import { QueryResult } from 'pg'
 * @import { TypeBookmarkReadClient } from './schemas/schema-bookmark-read.js'
 * @typedef {{ data: TypeBookmarkReadClient[], pagination: {
 *   before: string | null, after: string | null, before_id: string | null, after_id: string | null,
 *   top: boolean, bottom: boolean
 * } }} BookmarkPage
 */

test('bookmark pagination preserves ties and exact timestamps in both directions', { timeout: 60_000 }, async t => {
  const fixture = await integrationFixture(t)
  const config = loadConfig('api', {
    dotEnvPath: false,
    processEnv: {},
    envData: {
      DATABASE_URL: fixture.databaseUrl,
      REDIS_CACHE_URL: fixture.redisUrl,
      METRICS: 0,
      COOKIE_SECRET: 'bookmark-pagination-cookie-secret',
      JWT_SECRET: 'bookmark-pagination-jwt-secret',
      EMAIL_SENDING: false,
      EMAIL_VALIDATION: false,
      RATE_LIMITING: false,
      SWAGGER: false,
    },
  })
  const app = await createApp({ role: 'api', config, serverOptions: { logger: false } })
  try {
    /** @param {string} username */
    async function createUser (username) {
      /** @type {QueryResult<{id: string}>} */
      const { rows: [user] } = await app.pg.query('insert into users (username, email, password) values ($1, $2, $3) returning id',
        [username, `${username}@example.invalid`, 'not-a-login-password'])
      assert.ok(user)
      return user.id
    }

    const ownerId = await createUser('pagination-owner')
    const otherId = await createUser('pagination-other')
    /** @type {QueryResult<{jti: string}>} */
    const { rows: [token] } = await app.pg.query("insert into auth_tokens (owner_id, source) values ($1, 'api') returning jti", [ownerId])
    assert.ok(token)
    const authorization = `Bearer ${app.jwt.sign({ id: ownerId, username: 'pagination-owner', jti: token.jti })}`
    const tied = '2020-05-06T07:08:09.123456Z'
    const seed = /** @type {const} */ ([
      ['newest', 'A', '2020-05-06T07:08:09.123999Z'],
      ['untitled-z', null, tied],
      ['untitled-a', null, tied],
      ['title-z', 'Z', tied],
      ['same-title-z', 'A', tied],
      ['same-title-m', 'A', tied],
      ['same-title-a', 'A', tied],
      ['older', 'Z', '2020-05-06T07:08:09.123001Z'],
      ['oldest', 'Z', '2020-05-06T07:08:09.122999Z'],
    ])

    /** @param {string} owner @param {string} slug @param {string | null} title @param {string} timestamp */
    async function insertBookmark (owner, slug, title, timestamp) {
      /** @type {QueryResult<{id: string}>} */
      const { rows: [row] } = await app.pg.query('insert into bookmarks (owner_id, url, title, created_at) values ($1, $2, $3, $4) returning id',
        [owner, `https://example.invalid/${slug}`, title, timestamp])
      assert.ok(row)
      return row.id
    }

    const ids = []
    for (const [slug, title, timestamp] of seed.toReversed()) {
      ids.unshift(await insertBookmark(ownerId, slug, title, timestamp))
    }
    const foreignId = await insertBookmark(otherId, 'foreign', 'Z', '2020-05-06T07:08:09.120000Z')

    /** @param {Record<string, string>} params */
    function requestPage (params = {}) {
      const query = new URLSearchParams({ per_page: '2', ...params })
      return app.inject({ url: `/api/bookmarks?${query}`, headers: { authorization } })
    }

    /** @param {Record<string, string>} [params] @returns {Promise<BookmarkPage>} */
    async function getPage (params) {
      const response = await requestPage(params)
      assert.equal(response.statusCode, 200, response.body)
      return response.json()
    }

    /** @param {BookmarkPage} page */
    const pageIds = page => page.data.map(({ id }) => id)

    /** @param {BookmarkPage} page @param {'before' | 'after'} direction */
    function cursorParams ({ pagination }, direction) {
      const date = pagination[direction]
      const id = pagination[`${direction}_id`]
      assert.ok(date)
      assert.ok(id)
      return { [direction]: date, [`${direction}_id`]: id }
    }

    const first = await getPage()
    assert.deepEqual(pageIds(first), ids.slice(0, 2))
    assert.equal(first.pagination.top, true)
    assert.equal(first.pagination.after_id, null)
    const second = await getPage(cursorParams(first, 'before'))
    assert.deepEqual(pageIds(second), ids.slice(2, 4))
    const third = await getPage(cursorParams(second, 'before'))
    assert.deepEqual(pageIds(third), ids.slice(4, 6))
    const fourth = await getPage(cursorParams(third, 'before'))
    assert.deepEqual(pageIds(fourth), ids.slice(6, 8))
    const fifth = await getPage(cursorParams(fourth, 'before'))
    assert.deepEqual(pageIds(fifth), ids.slice(8))
    assert.equal(fifth.pagination.bottom, true)
    assert.equal(fifth.pagination.before_id, null)

    const backToFourth = await getPage(cursorParams(fifth, 'after'))
    assert.deepEqual(pageIds(backToFourth), pageIds(fourth))
    const backToThird = await getPage(cursorParams(backToFourth, 'after'))
    assert.deepEqual(pageIds(backToThird), pageIds(third))
    const backToSecond = await getPage(cursorParams(backToThird, 'after'))
    assert.deepEqual(pageIds(backToSecond), pageIds(second))
    const backToFirst = await getPage(cursorParams(backToSecond, 'after'))
    assert.deepEqual(pageIds(backToFirst), pageIds(first))
    assert.equal(backToFirst.pagination.top, true)

    const dateJump = await getPage({ before: '2020-05-06T07:08:09.123800Z' })
    assert.deepEqual(pageIds(dateJump), ids.slice(1, 3))
    const partialTop = await getPage(cursorParams(dateJump, 'after'))
    assert.deepEqual(pageIds(partialTop), ids.slice(0, 1))
    assert.equal(partialTop.pagination.top, true)
    assert.deepEqual(pageIds(await getPage(cursorParams(partialTop, 'before'))), pageIds(dateJump))

    const { before, before_id: beforeId } = first.pagination
    assert.ok(before)
    assert.ok(beforeId)
    assert.equal(before, '2020-05-06T07:08:09.123Z')
    assert.equal(second.pagination.after, '2020-05-06T07:08:09.124Z')
    const legacy = await getPage({ before })
    assert.deepEqual(pageIds(legacy), ids.slice(-1))
    assert.deepEqual(pageIds(await getPage({ after: tied })), ids.slice(5, 7), 'legacy after is inclusive')
    assert.deepEqual(await getPage({ before, before_id: foreignId }), legacy, 'another owner’s ID behaves like a missing cursor')
    await app.pg.query('delete from bookmarks where owner_id = $1 and id = $2', [ownerId, beforeId])
    assert.deepEqual(await getPage({ before, before_id: beforeId }), legacy, 'a deleted cursor falls back to the date')

    assert.equal((await requestPage({ before_id: beforeId })).statusCode, 400)
    assert.equal((await requestPage({ before, before_id: 'not-a-uuid' })).statusCode, 400)
    assert.equal((await requestPage({ before, before_id: beforeId, after: tied })).statusCode, 400)
  } finally {
    await app.close()
  }
})
