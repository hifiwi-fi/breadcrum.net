/** @import { QueryResult } from 'pg' */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Client } from 'pg'
import { loadConfig } from '#config/config.js'

const droppedIndexes = [
  'idx_bookmarks_owner',
  'idx_archives_owner',
  'idx_episodes_owner',
  'idx_tags_owner',
  'idx_podcast_feeds_owner',
  'idx_bookmarks_tags_bookmarks_id',
  'idx_auth_tokens_owner',
  'idx_passkeys_credential_id',
]

const coveringIndexes = [
  'idx_bookmarks_owner_created_at',
  'idx_archives_owner_created_at',
  'idx_episodes_owner_created_at',
  'tags_owner_id_id_key',
  'tags_owner_id_name_key',
  'podcast_feeds_owner_id_id_key',
  'pkey_bookmarks_tags',
  'idx_auth_tokens_pagination',
  'passkeys_credential_id_key',
]

test('redundant single-column indexes are replaced by covering indexes', async t => {
  const client = new Client({ connectionString: loadConfig('api').DATABASE_URL, ssl: false })
  await client.connect()
  t.after(async () => {
    await client.end()
  })

  /** @type {QueryResult<{ indexname: string }>} */
  const result = await client.query(`
    select indexname
    from pg_indexes
    where schemaname = 'public'
      and indexname = any($1::text[])
    order by indexname
  `, [[...droppedIndexes, ...coveringIndexes]])

  const present = new Set(result.rows.map(row => row.indexname))
  for (const name of droppedIndexes) {
    assert.equal(present.has(name), false, `expected redundant index ${name} to be dropped`)
  }
  for (const name of coveringIndexes) {
    assert.equal(present.has(name), true, `expected covering index ${name} to exist`)
  }
})
