/* eslint-disable camelcase */

/**
 * @import { PgClient } from '../types/pg-client.js'
 */

import SQL from '@nearform/sql'

/**
 * Retrieves or creates a default podcast feed for a given user.
 *
 * This function first attempts to retrieve the user's default podcast feed ID from the database.
 * If the user does not have a default podcast feed, the function creates a new podcast feed,
 * assigns it as the user's default, and returns the new feed's ID.
 *
 * The process of creating a new feed and updating the user's default feed ID is performed
 * within a database transaction to ensure data consistency.
 *
 * @param {Object} params - The function parameters.
 * @param {PgClient} params.client - The database client for executing queries, an instance of a pg connection from `fastify.pg` or `node-pg`.
 * @param {string} params.userId - The ID of the user for whom to retrieve or create the default podcast feed.
 * @param {AbortSignal | undefined} [params.signal]
 * @param {boolean} [params.inTransaction] Leave commit and rollback to the caller.
 * @returns {Promise<string>} The ID of the default podcast feed for the given user.
 * @throws {Error} Throws an error if the database transaction fails.
 */
export async function getOrCreateDefaultFeed ({
  client,
  userId,
  signal,
  inTransaction = false,
}) {
  signal?.throwIfAborted()
  const getDefaultFeed = SQL`
    SELECT default_podcast_feed_id
    FROM users
    WHERE id = ${userId};
  `

  const defaultFeedResults = await client.query(getDefaultFeed)
  signal?.throwIfAborted()
  let { default_podcast_feed_id } = defaultFeedResults.rows[0]

  if (!default_podcast_feed_id) {
    try {
      if (!inTransaction) await client.query(SQL`BEGIN`)
      signal?.throwIfAborted()
      const createDefaultFeed = SQL`
      INSERT INTO podcast_feeds (owner_id)
      VALUES (${userId})
      returning id;
      `

      const defaultFeedResults = await client.query(createDefaultFeed)

      default_podcast_feed_id = defaultFeedResults.rows[0].id

      const applyDefaultFeed = SQL`
      update users
      set default_podcast_feed_id = ${default_podcast_feed_id}
      where id = ${userId};
      `

      signal?.throwIfAborted()
      await client.query(applyDefaultFeed)
      signal?.throwIfAborted()
      if (!inTransaction) await client.query(SQL`COMMIT`)
    } catch (err) {
      if (!inTransaction) await client.query(SQL`ROLLBACK`)
      throw err
    }
  }

  return default_podcast_feed_id
}
