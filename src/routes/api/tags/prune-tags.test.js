import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { Client } from 'pg'
import { integrationFixture } from '#test/integration-fixture.js'

/** @import { TestContext } from 'node:test' */
/** @import { QueryResult } from 'pg' */

/** @param {string} databaseUrl @param {TestContext} t */
async function connect (databaseUrl, t) {
  const client = new Client({ connectionString: databaseUrl, statement_timeout: 8000 })
  await client.connect()
  t.after(() => client.end())
  /** @type {QueryResult<{ pid: number }>} */
  const result = await client.query('select pg_backend_pid() as pid')
  const row = result.rows[0]
  assert.ok(row)
  return { client, pid: row.pid }
}

/** @param {Client} db */
async function seed (db) {
  const owner = randomUUID()
  const otherOwner = randomUUID()
  const first = randomUUID()
  const second = randomUUID()
  const tag = randomUUID()
  const unrelated = randomUUID()
  const insertUser = 'insert into users (id, username, email, password) values ($1, $2, $3, $4)'
  for (const id of [owner, otherOwner]) {
    await db.query(insertUser, [id, id, `${id}@example.com`, 'fixture'])
  }
  await db.query('insert into bookmarks (id, owner_id, url) values ($2, $1, $4), ($3, $1, $5)', [
    owner, first, second, `https://example.com/${first}`, `https://example.com/${second}`,
  ])
  await db.query("insert into tags (id, owner_id, name) values ($1, $2, 'reading'), ($3, $4, 'unrelated')", [
    tag, owner, unrelated, otherOwner,
  ])
  await db.query('insert into bookmarks_tags (bookmark_id, tag_id) values ($1, $2)', [first, tag])
  return { owner, first, second, tag, unrelated }
}

/** @param {TestContext} t @param {Client} observer @param {number} blocked @param {number} blocker */
async function waitForLock (t, observer, blocked, blocker) {
  await t.waitFor(async () => {
    /** @type {QueryResult<{ pids: number[] }>} */
    const result = await observer.query('select pg_blocking_pids($1) as pids', [blocked])
    assert.ok(result.rows[0]?.pids.includes(blocker))
  }, { timeout: 2000, interval: 20 })
}

const attach = 'insert into bookmarks_tags (bookmark_id, tag_id) values ($1, $2)'
const detach = 'delete from bookmarks_tags where bookmark_id = $1 and tag_id = $2'
const findTag = 'select id from tags where id = $1'
const findTombstones = "select resource_id from sync_tombstones where owner_id = $1 and resource_type = 'tag'"

test('tag pruning against migrated PostgreSQL', { timeout: 45000 }, async t => {
  const { databaseUrl } = await integrationFixture(t)

  await t.test('preserves a membership committed while pruning waits, without sweeping other tags', async t => {
    const { client: observer } = await connect(databaseUrl, t)
    const { client: attaching, pid: attachingPid } = await connect(databaseUrl, t)
    const { client: detaching, pid: detachingPid } = await connect(databaseUrl, t)
    const { owner, first, second, tag, unrelated } = await seed(observer)

    await attaching.query('begin')
    await attaching.query(attach, [second, tag])
    const removal = detaching.query(detach, [first, tag])
    removal.catch(() => {})
    await waitForLock(t, observer, detachingPid, attachingPid)
    await attaching.query('commit')
    await removal

    const { rows } = await observer.query('select bookmark_id from bookmarks_tags where tag_id = $1', [tag])
    assert.deepEqual(rows, [{ bookmark_id: second }])
    assert.equal((await observer.query(findTag, [unrelated])).rowCount, 1)
    assert.deepEqual((await observer.query(findTombstones, [owner])).rows, [])
  })

  await t.test('prunes once when two transactions remove the last two memberships', async t => {
    const { client: observer } = await connect(databaseUrl, t)
    const { client: left, pid: leftPid } = await connect(databaseUrl, t)
    const { client: right, pid: rightPid } = await connect(databaseUrl, t)
    const { owner, first, second, tag, unrelated } = await seed(observer)
    await observer.query(attach, [second, tag])

    await left.query('begin')
    await left.query(detach, [first, tag])
    assert.equal((await left.query(findTag, [tag])).rowCount, 1)
    const removal = right.query(detach, [second, tag])
    removal.catch(() => {})
    await waitForLock(t, observer, rightPid, leftPid)
    await left.query('commit')
    await removal

    assert.equal((await observer.query(findTag, [tag])).rowCount, 0)
    assert.equal((await observer.query(findTag, [unrelated])).rowCount, 1)
    assert.deepEqual((await observer.query(findTombstones, [owner])).rows, [{ resource_id: tag }])
  })

  await t.test('rolling back migration 031 restores the old global sweep', async t => {
    const { client } = await connect(databaseUrl, t)
    const { first, tag, unrelated } = await seed(client)
    await client.query(await readFile(new URL('../../../../migrations/031.undo.sync-change-capture.sql', import.meta.url), 'utf8'))
    await client.query(detach, [first, tag])
    assert.equal((await client.query(findTag, [tag])).rowCount, 0)
    assert.equal((await client.query(findTag, [unrelated])).rowCount, 0)
  })
})
