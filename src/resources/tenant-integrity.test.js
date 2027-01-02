import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { Client } from 'pg'
import { loadEnvironment } from '#config/config.js'
import { ownerDatabaseUrlFromEnv } from '#lib/dev-db-roles.js'

/** @param {string} constraint */
const foreignKey = constraint => ({ code: '23503', constraint })

test('schema rejects cross-tenant references and scopes tag pruning', async t => {
  const client = new Client({ connectionString: ownerDatabaseUrlFromEnv(loadEnvironment()).toString(), ssl: false })
  await client.connect()
  const suffix = randomUUID().replaceAll('-', '').slice(0, 12)
  const alice = randomUUID()
  const bob = randomUUID()
  t.after(async () => {
    try {
      await client.query('delete from users where id = any($1::uuid[])', [[alice, bob]])
    } finally {
      await client.end()
    }
  })

  const aliceBookmark = randomUUID()
  const bobBookmark = randomUUID()
  const aliceTag = randomUUID()
  const bobTag = randomUUID()
  const bobOrphanTag = randomUUID()
  const aliceFeed = randomUUID()
  const bobFeed = randomUUID()

  await client.query(`
    insert into users (id, username, email, password) values
      ($1, $3, $4, 'unused'),
      ($2, $5, $6, 'unused')
  `, [
    alice,
    bob,
    `tenant_alice_${suffix}`,
    `tenant_alice_${suffix}@example.invalid`,
    `tenant_bob_${suffix}`,
    `tenant_bob_${suffix}@example.invalid`,
  ])
  await client.query(`
    insert into bookmarks (id, owner_id, url) values
      ($1, $3, 'https://example.test/one'),
      ($2, $4, 'https://example.test/one')
  `, [aliceBookmark, bobBookmark, alice, bob])
  await client.query(`
    insert into tags (id, owner_id, name) values
      ($1, $4, 'linked'),
      ($2, $5, 'linked'),
      ($3, $5, 'orphan')
  `, [aliceTag, bobTag, bobOrphanTag, alice, bob])
  await client.query(`
    insert into podcast_feeds (id, owner_id) values
      ($1, $3),
      ($2, $4)
  `, [aliceFeed, bobFeed, alice, bob])
  await client.query(
    'insert into bookmarks_tags (bookmark_id, tag_id, owner_id) values ($1, $2, $3)',
    [aliceBookmark, aliceTag, alice]
  )

  await assert.rejects(
    client.query('insert into bookmarks_tags (bookmark_id, tag_id, owner_id) values ($1, $2, $3)', [aliceBookmark, bobTag, alice]),
    foreignKey('fk_tag_tenant')
  )
  await assert.rejects(
    client.query('insert into bookmarks_tags (bookmark_id, tag_id, owner_id) values ($1, $2, $3)', [aliceBookmark, bobTag, bob]),
    foreignKey('fk_bookmark_tenant')
  )
  await assert.rejects(
    client.query(
      "insert into archives (id, owner_id, bookmark_id, url, extraction_method) values ($1, $2, $3, 'https://example.test/archive', 'server')",
      [randomUUID(), bob, aliceBookmark]
    ),
    foreignKey('fk_bookmark_tenant')
  )
  await assert.rejects(
    client.query(
      "insert into episodes (id, owner_id, bookmark_id, podcast_feed_id, type, medium) values ($1, $2, $3, $4, 'redirect', 'audio')",
      [randomUUID(), alice, bobBookmark, aliceFeed]
    ),
    foreignKey('fk_bookmark_tenant')
  )
  await assert.rejects(
    client.query(
      "insert into episodes (id, owner_id, bookmark_id, podcast_feed_id, type, medium) values ($1, $2, $3, $4, 'redirect', 'audio')",
      [randomUUID(), alice, aliceBookmark, bobFeed]
    ),
    foreignKey('fk_podcast_feed_tenant')
  )
  await assert.rejects(
    client.query('update users set default_podcast_feed_id = $2 where id = $1', [alice, bobFeed]),
    foreignKey('fk_default_podcast_feed_tenant')
  )

  await client.query('delete from bookmarks where id = $1', [aliceBookmark])
  const remainingTags = await client.query(
    'select id from tags where owner_id = any($1::uuid[]) order by id',
    [[alice, bob]]
  )
  assert.deepEqual(
    remainingTags.rows.map(row => row.id),
    [bobTag, bobOrphanTag].sort()
  )
})
