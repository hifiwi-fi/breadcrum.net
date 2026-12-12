import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadConfig } from '#config/config.js'
import { createApp } from '#test/helper.js'
import { integrationFixture } from '#test/integration-fixture.js'

/**
 * @import { QueryResult } from 'pg'
 * @import { TypeBookmarkReadClient } from './schemas/schema-bookmark-read.js'
 * @typedef {{ data: TypeBookmarkReadClient[], pagination: {
 *   before: string | null, after: string | null, before_cursor: string | null, after_cursor: string | null,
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
    /** @param {string} id @param {string} username */
    async function authorize (id, username) {
      /** @type {QueryResult<{jti: string}>} */
      const { rows: [token] } = await app.pg.query("insert into auth_tokens (owner_id, source) values ($1, 'api') returning jti", [id])
      assert.ok(token)
      return `Bearer ${app.jwt.sign({ id, username, jti: token.jti })}`
    }
    const authorization = await authorize(ownerId, 'pagination-owner')
    const otherAuthorization = await authorize(otherId, 'pagination-other')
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

    /** @type {string[]} */
    const ids = []
    for (const [slug, title, timestamp] of seed.toReversed()) {
      ids.unshift(await insertBookmark(ownerId, slug, title, timestamp))
    }
    await insertBookmark(otherId, 'foreign', 'Z', tied)

    /** @param {Record<string, string>} params @param {string} auth */
    function requestPage (params = {}, auth = authorization) {
      const query = new URLSearchParams({ per_page: '2', ...params })
      return app.inject({ url: `/api/bookmarks?${query}`, headers: { authorization: auth } })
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
      const cursor = pagination[`${direction}_cursor`]
      assert.ok(cursor)
      return { [`${direction}_cursor`]: cursor }
    }

    const first = await getPage()
    assert.deepEqual(pageIds(first), ids.slice(0, 2))
    assert.equal(first.pagination.top, true)
    assert.equal(first.pagination.after_cursor, null)
    assert.ok(first.data.every(row => !Object.hasOwn(row, 'cursor_created_at')))
    const second = await getPage(cursorParams(first, 'before'))
    assert.deepEqual(pageIds(second), ids.slice(2, 4))
    const third = await getPage(cursorParams(second, 'before'))
    assert.deepEqual(pageIds(third), ids.slice(4, 6))
    const fourth = await getPage(cursorParams(third, 'before'))
    assert.deepEqual(pageIds(fourth), ids.slice(6, 8))
    const fifth = await getPage(cursorParams(fourth, 'before'))
    assert.deepEqual(pageIds(fifth), ids.slice(8))
    assert.equal(fifth.pagination.bottom, true)
    assert.equal(fifth.pagination.before_cursor, null)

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

    const { before, before_cursor: beforeCursor } = first.pagination
    assert.equal(before, '2020-05-06T07:08:09.123Z')
    assert.equal(second.pagination.after, '2020-05-06T07:08:09.124Z')
    assert.deepEqual(pageIds(await getPage({ before })), ids.slice(-1), 'legacy before is exclusive')
    assert.deepEqual(pageIds(await getPage({ after: tied })), ids.slice(5, 7), 'legacy after is inclusive')

    await t.test('rejects invalid, tampered and cross-owner cursors', async () => {
      assert.ok(beforeCursor)
      const tampered = (beforeCursor[0] === 'A' ? 'B' : 'A') + beforeCursor.slice(1)
      for (const params of [
        { before_cursor: 'invalid!' },
        { before_cursor: 'a'.repeat(8193) },
        { before_cursor: tampered },
        { after_cursor: beforeCursor },
        { before_cursor: beforeCursor, after: tied },
        { before_cursor: beforeCursor, url: 'https://example.invalid/' },
      ]) {
        assert.equal((await requestPage(params)).statusCode, 400)
      }
      const foreign = await requestPage({ before_cursor: beforeCursor }, otherAuthorization)
      assert.equal(foreign.statusCode, 400)
      assert.equal(foreign.json().message, 'Invalid bookmark cursor')
    })

    await t.test('replays the issued boundary after a title or URL edit or deletion', async () => {
      const updateUrl = 'update bookmarks set url = $1 where owner_id = $2 and id = $3'
      const reverseCursor = cursorParams(second, 'after')
      await app.pg.query(updateUrl, ['https://example.invalid/untitled-zz', ownerId, ids[2]])
      assert.deepEqual(pageIds(await getPage(reverseCursor)), pageIds(first), 'reverse cursor keeps the old URL boundary')
      await app.pg.query(updateUrl, ['https://example.invalid/untitled-a', ownerId, ids[2]])

      const forwardCursor = cursorParams(first, 'before')
      await app.pg.query('update bookmarks set title = $1 where owner_id = $2 and id = $3', ['ZZ', ownerId, ids[1]])
      assert.deepEqual(pageIds(await getPage(forwardCursor)), pageIds(second), 'forward cursor keeps the old title and excludes the moved anchor')
      await app.pg.query('delete from bookmarks where owner_id = $1 and id = $2', [ownerId, ids[1]])
      assert.deepEqual(pageIds(await getPage(forwardCursor)), pageIds(second), 'a deleted anchor keeps the exact boundary')
    })
  } finally {
    await app.close()
  }
})
