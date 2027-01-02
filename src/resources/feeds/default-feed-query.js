/** @import { PgClient } from '../types/pg-client.js' */
/** @import { QueryResult } from 'pg' */
import SQL from '@nearform/sql'

/**
 * Resolve the default feed within the caller's transaction. The account row
 * lock serializes requests that try to create the initial feed concurrently.
 * @param {{client: PgClient, userId: string}} params
 * @returns {Promise<string>}
 */
export async function getOrCreateDefaultFeed ({ client, userId }) {
  /** @type {QueryResult<{default_podcast_feed_id: string | null}>} */
  const account = await client.query(SQL`
    select default_podcast_feed_id from users where id = ${userId} for update
  `)
  const row = account.rows[0]
  if (!row) throw new Error('Cannot resolve a default feed for a missing account')
  if (row.default_podcast_feed_id) return row.default_podcast_feed_id

  /** @type {QueryResult<{id: string}>} */
  const created = await client.query(SQL`
    insert into podcast_feeds (owner_id) values (${userId}) returning id
  `)
  const feed = created.rows[0]
  if (!feed) throw new Error('Failed to create default podcast feed')

  await client.query(SQL`
    update users set default_podcast_feed_id = ${feed.id} where id = ${userId}
  `)
  return feed.id
}
