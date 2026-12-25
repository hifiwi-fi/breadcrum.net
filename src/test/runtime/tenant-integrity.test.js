/** @import { TestContext } from 'node:test' */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { Client } from 'pg'
import { integrationFixture } from '../integration-fixture.js'

const execFileAsync = promisify(execFile)
const root = new URL('../../../', import.meta.url)
const cli = fileURLToPath(new URL('node_modules/postgrator-cli/index.js', root))

const legacyLink = 'insert into bookmarks_tags (bookmark_id, tag_id) values ($1, $2)'
const ownedLink = 'insert into bookmarks_tags (bookmark_id, tag_id, owner_id) values ($1, $2, $3)'
const insertArchive = `insert into archives (id, owner_id, bookmark_id, url, extraction_method)
  values ($1, $2, $3, 'https://example.test/archive', 'server')`
const insertEpisode = `insert into episodes (id, owner_id, bookmark_id, podcast_feed_id, type, medium)
  values ($1, $2, $3, $4, 'redirect', 'audio')`
const setDefault = 'update users set default_podcast_feed_id = $2 where id = $1'

/** @param {string} constraint */
const foreignKey = constraint => ({ code: '23503', constraint })

test('tenant integrity migrations', { timeout: 120000 }, async t => {
  const { databaseUrl } = await integrationFixture(t)
  await t.test('fresh database sessions bound SQL execution and lock waits', t => verifyTimeoutDefaults(t, databaseUrl))
  await t.test('upgrade and rollback preserve legacy writes and cascades', t => verifyTenantIntegrity(t, databaseUrl))
})

/** @param {TestContext} t @param {string} databaseUrl */
async function verifyTimeoutDefaults (t, databaseUrl) {
  const client = new Client({ connectionString: databaseUrl, ssl: false })
  await client.connect()
  t.after(() => client.end())
  const { rows } = await client.query(`
    select current_setting('statement_timeout') as statement,
      current_setting('lock_timeout') as lock,
      current_setting('idle_in_transaction_session_timeout') as idle
  `)
  assert.deepEqual(rows, [{ statement: '1min', lock: '5s', idle: '30s' }])

  // Use a shorter value to verify cancellation without a minute-long sleep.
  await client.query("set statement_timeout = '30ms'")
  await assert.rejects(client.query('select pg_sleep(1)'), { code: '57014' })
  await client.query('select 1')
}

/** @param {TestContext} t @param {string} databaseUrl */
async function verifyTenantIntegrity (t, databaseUrl) {
  const url = new URL(databaseUrl)
  const client = new Client({ connectionString: databaseUrl, ssl: false })
  await client.connect()
  t.after(() => client.end())

  /** @param {number} version */
  const migrate = version => execFileAsync(process.execPath, [cli, '--no-config', `--to=${version}`], {
    cwd: root,
    env: {
      PGHOST: url.hostname,
      PGPORT: url.port,
      PGUSER: decodeURIComponent(url.username),
      PGPASSWORD: decodeURIComponent(url.password),
      PGDATABASE: url.pathname.slice(1),
      PGSSLMODE: 'disable',
    },
    timeout: 30000,
    killSignal: 'SIGKILL',
    signal: t.signal,
  })

  /** @param {string} bookmark */
  const links = async bookmark => (await client.query(
    'select tag_id, owner_id from bookmarks_tags where bookmark_id = $1 order by tag_id', [bookmark]
  )).rows
  const tagIds = async () => (await client.query('select id from tags order by id')).rows.map(row => row.id)
  /** @param {string} owner @param {...string} tags */
  const expectedLinks = (owner, ...tags) => tags.sort().map(tagId => ({ tag_id: tagId, owner_id: owner }))

  await migrate(30)
  const alice = randomUUID()
  const bob = randomUUID()
  const bookmark = randomUUID()
  const otherBookmark = randomUUID()
  const bobBookmark = randomUUID()
  const tag = randomUUID()
  const orphan = randomUUID()
  const bobTag = randomUUID()
  const pruneTag = randomUUID()
  const feed = randomUUID()
  const bobFeed = randomUUID()
  const archive = randomUUID()
  const episode = randomUUID()
  const feedEpisode = randomUUID()
  await client.query(`insert into users (id, username, email, password) values
    ($1, 'alice', 'alice@example.test', 'unused'), ($2, 'bob', 'bob@example.test', 'unused')`, [alice, bob])
  await client.query(`insert into bookmarks (id, owner_id, url) values
    ($1, $4, 'https://example.test/one'), ($2, $4, 'https://example.test/two'), ($3, $5, 'https://example.test/one')`,
  [bookmark, otherBookmark, bobBookmark, alice, bob])
  await client.query(`insert into tags (id, owner_id, name) values
    ($1, $5, 'linked'), ($2, $5, 'orphan'), ($3, $6, 'orphan'), ($4, $5, 'prune')`,
  [tag, orphan, bobTag, pruneTag, alice, bob])
  await client.query('insert into podcast_feeds (id, owner_id) values ($1, $3), ($2, $4)', [feed, bobFeed, alice, bob])
  await client.query(legacyLink, [bookmark, tag])
  await client.query(legacyLink, [otherBookmark, pruneTag])
  await client.query(legacyLink, [bobBookmark, orphan])
  await client.query(insertArchive, [archive, bob, bookmark])

  await migrate(36)
  assert.deepEqual(await links(bookmark), [{ tag_id: tag, owner_id: null }])
  await assert.rejects(client.query(legacyLink, [bookmark, bobTag]), foreignKey('fk_tag_tenant'))
  await assert.rejects(client.query(insertArchive, [randomUUID(), bob, bookmark]), foreignKey('fk_bookmark_tenant'))
  await client.query('delete from bookmarks where id = $1', [otherBookmark])
  assert.deepEqual(await tagIds(), [tag, orphan, bobTag].sort())

  // A historical mismatch aborts the backfill without rewriting either link.
  await assert.rejects(migrate(37), /fk_tag_tenant/)
  assert.deepEqual(await links(bobBookmark), [{ tag_id: orphan, owner_id: null }])
  assert.deepEqual(await links(bookmark), [{ tag_id: tag, owner_id: null }])
  // Keep the tag referenced while removing the mismatched legacy link.
  await client.query(ownedLink, [bookmark, orphan, alice])
  await client.query('delete from bookmarks_tags where bookmark_id = $1', [bobBookmark])
  await migrate(37)
  assert.deepEqual(await links(bookmark), expectedLinks(alice, tag, orphan))

  // Existing rows in other tables are validated separately and not repaired either.
  await assert.rejects(migrate(38), /fk_bookmark_tenant/)
  assert.equal((await client.query('select owner_id from archives where id = $1', [archive])).rows[0]?.owner_id, bob)
  await client.query('delete from archives where id = $1', [archive])
  await migrate(39)

  await assert.rejects(client.query(legacyLink, [bookmark, bobTag]), foreignKey('fk_tag_tenant'))
  await assert.rejects(client.query(ownedLink, [bookmark, bobTag, bob]), foreignKey('fk_bookmark_tenant'))
  await assert.rejects(client.query(insertArchive, [archive, bob, bookmark]), foreignKey('fk_bookmark_tenant'))
  await assert.rejects(client.query(insertEpisode, [episode, alice, bobBookmark, feed]), foreignKey('fk_bookmark_tenant'))
  await assert.rejects(client.query(insertEpisode, [episode, alice, bookmark, bobFeed]), foreignKey('fk_podcast_feed_tenant'))
  await assert.rejects(client.query(setDefault, [alice, bobFeed]), foreignKey('fk_default_podcast_feed_tenant'))

  // Full rollback removes the new column and permits the legacy shape again.
  await migrate(30)
  await assert.rejects(links(bookmark), { code: '42703' })
  await client.query(setDefault, [alice, bobFeed])
  await client.query(setDefault, [alice, null])
  await client.query(legacyLink, [bobBookmark, bobTag])
  await migrate(39)
  assert.deepEqual(await links(bobBookmark), [{ tag_id: bobTag, owner_id: bob }])
  assert.deepEqual(await links(bookmark), expectedLinks(alice, tag, orphan))

  const ownerColumn = await client.query(`select attnotnull from pg_attribute
    where attrelid = 'bookmarks_tags'::regclass and attname = 'owner_id'`)
  assert.deepEqual(ownerColumn.rows, [{ attnotnull: true }])

  // Legacy writers can omit the owner or pass null; a non-null owner is never changed.
  await client.query('delete from tags where id = $1', [orphan])
  assert.deepEqual(await links(bookmark), [{ tag_id: tag, owner_id: alice }])
  await client.query('insert into tags (id, owner_id, name) values ($1, $2, $3)', [orphan, alice, 'orphan'])
  await client.query('insert into tags (id, owner_id, name) values ($1, $2, $3)', [pruneTag, alice, 'prune'])
  await client.query('insert into bookmarks (id, owner_id, url) values ($1, $2, $3)', [otherBookmark, alice, 'https://example.test/two'])
  await client.query(legacyLink, [otherBookmark, tag])
  await client.query(ownedLink, [otherBookmark, pruneTag, null])
  assert.deepEqual(await links(otherBookmark), expectedLinks(alice, tag, pruneTag))
  await client.query('delete from bookmarks where id = $1', [otherBookmark])
  assert.deepEqual(await tagIds(), [tag, orphan, bobTag].sort())

  await client.query(insertArchive, [archive, alice, bookmark])
  await client.query(insertEpisode, [episode, alice, bookmark, feed])
  await client.query(insertEpisode, [feedEpisode, bob, bobBookmark, bobFeed])
  await client.query(setDefault, [bob, bobFeed])
  await assert.rejects(client.query('delete from podcast_feeds where id = $1', [bobFeed]), foreignKey('fk_default_podcast_feed_tenant'))
  await client.query(setDefault, [bob, null])
  await client.query('delete from podcast_feeds where id = $1', [bobFeed])
  assert.equal((await client.query('select id from episodes where id = $1', [feedEpisode])).rowCount, 0)

  await client.query('delete from bookmarks where id = $1', [bookmark])
  assert.deepEqual(await links(bookmark), [])
  assert.equal((await client.query('select id from archives')).rowCount, 0)
  assert.equal((await client.query('select id from episodes')).rowCount, 0)
  assert.deepEqual(await tagIds(), [orphan, bobTag].sort())
  assert.deepEqual(await links(bobBookmark), [{ tag_id: bobTag, owner_id: bob }])

  await client.query(setDefault, [alice, feed])
  await client.query('delete from users where id = $1', [alice])
  assert.equal((await client.query('select id from podcast_feeds')).rowCount, 0)
  assert.deepEqual(await tagIds(), [bobTag])
}
