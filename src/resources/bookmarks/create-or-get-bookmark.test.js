import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Client } from 'pg'
import { integrationFixture } from '#test/integration-fixture.js'
import { createOrGetBookmark } from './create-or-get-bookmark.js'

/**
 * @import { QueryResult } from 'pg'
 * @typedef {{ title: string | null, summary: string | null, done: boolean, updated_at: Date }} BookmarkMetadataRow
 */

test('bookmark creation finds a concurrent winner without changing it and is scoped to the owner', { timeout: 30000 }, async t => {
  const { databaseUrl } = await integrationFixture(t)
  await t.test('two transactions competing for the same owner and URL', async t => {
    const writer = new Client({ connectionString: databaseUrl, ssl: false })
    const contender = new Client({ connectionString: databaseUrl, ssl: false })
    t.after(async () => {
      await writer.end()
      await contender.end()
    })
    await Promise.all([writer.connect(), contender.connect()])

    const ownerId = randomUUID()
    const anotherOwnerId = randomUUID()
    const url = 'https://example.com/article'
    await writer.query(`
      insert into users (id, username, email, password)
      values ($1, 'first', 'first@example.com', ''), ($2, 'second', 'second@example.com', '')
    `, [ownerId, anotherOwnerId])

    await writer.query('begin')
    const first = await createOrGetBookmark(writer, {
      ownerId, url, title: 'Feed title', summary: 'Feed summary',
    })
    assert.equal(first.created, true)
    assert.equal(first.bookmark.title, 'Feed title')

    const metadataQuery = 'select title, summary, done, updated_at from bookmarks where id = $1'
    /** @type {QueryResult<BookmarkMetadataRow>} */
    const before = await writer.query(metadataQuery, [first.bookmark.id])
    assert.deepEqual(before.rows.map(({ title, summary, done }) => ({ title, summary, done })), [
      { title: 'Feed title', summary: 'Feed summary', done: false },
    ])

    await contender.query('begin')
    await contender.query("set local statement_timeout = '5s'")
    /** @type {QueryResult<{ pid: number }>} */
    const backend = await contender.query('select pg_backend_pid() as pid')
    const pid = backend.rows[0]?.pid
    assert.ok(pid)
    const competing = createOrGetBookmark(contender, { ownerId, url, title: 'Other title', done: true })
    // Observe a failure immediately even if the blocker check below never succeeds.
    competing.catch(() => {})
    await t.waitFor(async () => {
      /** @type {QueryResult<{ blocked: boolean }>} */
      const wait = await writer.query('select pg_backend_pid() = any(pg_blocking_pids($1)) as blocked', [pid])
      assert.equal(wait.rows[0]?.blocked, true)
    }, { timeout: 2000 })
    await writer.query('commit')

    assert.deepEqual(await competing, { bookmark: first.bookmark, created: false })
    /** @type {QueryResult<BookmarkMetadataRow>} */
    const after = await contender.query(metadataQuery, [first.bookmark.id])
    assert.deepEqual(after.rows, before.rows)

    const duplicate = await createOrGetBookmark(contender, { ownerId, url, note: 'ignored\0note' })
    assert.deepEqual(duplicate, { bookmark: first.bookmark, created: false })

    const otherOwner = await createOrGetBookmark(contender, { ownerId: anotherOwnerId, url })
    assert.equal(otherOwner.created, true)
    assert.notEqual(otherOwner.bookmark.id, first.bookmark.id)
    assert.equal(otherOwner.bookmark.title, url)
    await contender.query('commit')
  })
})
